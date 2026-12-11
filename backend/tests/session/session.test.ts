import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionManager } from '../../src/session/session-manager.js';
import { ChatCompletionRequest } from '../../src/types/openai.js';
import { RoutingDecision, TierLevel, TierModelConfig } from '../../src/types/router.js';
import { registerTurn, resolveIR, inputOf, toIR } from '../helpers/ir.js';
import { classifyRequestPurpose } from '../../src/session/session-purpose.js';

describe('Monotonic Session Ratchet & Zero-Header Fingerprinting', () => {
  let sessionManager: SessionManager;

  const mockModelFinder = (tier: TierLevel): TierModelConfig => ({
    id: `mock-${tier}-model`,
    provider: `provider-${tier}`,
    realModel: `real-${tier}`,
    pricing: { input: 1, cacheRead: 0.1, output: 2 },
    supportsStreaming: true,
    supportsTools: true,
    supportsJsonSchema: true,
  });

  beforeEach(() => {
    sessionManager = new SessionManager({ enabled: true, strategy: 'monotonic' });
  });

  it('should track conversation across turns using Prefix Chain hash without any headers', () => {
    // Turn 1
    const req1: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'What is the speed of light?' }],
    };

    const resolve1 = resolveIR(sessionManager, req1);
    assert.strictEqual(resolve1.lookupType, 'cold_start');
    const sessionId1 = resolve1.sessionId;
    // 64 random bits, 16 hex: one console line (ADR-0002 §1 item 8).
    assert.match(sessionId1, /^sess_[0-9a-f]{16}$/);

    // Turn 1 completes with assistant reply
    const assistantReply1 = 'The speed of light in vacuum is approximately 299,792,458 meters per second.';
    registerTurn(sessionManager, sessionId1, req1.messages, assistantReply1);

    // Turn 2 (Client sends full conversation history, NO headers)
    const req2: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: 'What is the speed of light?' },
        { role: 'assistant', content: assistantReply1 },
        { role: 'user', content: 'And in miles per second?' },
      ],
    };

    const resolve2 = resolveIR(sessionManager, req2);
    assert.strictEqual(resolve2.lookupType, 'prefix_chain', 'Should locate session via prefix chain hash of prior turn');
    assert.strictEqual(resolve2.sessionId, sessionId1, 'Session ID must match across turns');
  });

  it('should enforce Monotonic Ratchet: allow escalation, block downgrade, and preserve pinned model', () => {
    const sessionId = 'test-session-ratchet-1';

    // Turn 1: Simple greeting -> lite
    const decisionTurn1: RoutingDecision = {
      targetTier: 'lite',
      confidence: 0.95,
      reason: 'Simple greeting',
      needsSchemaValidation: false,
    };

    const r1 = sessionManager.applyRatchet(sessionId, decisionTurn1, mockModelFinder);
    assert.strictEqual(r1.finalDecision.targetTier, 'lite');
    assert.strictEqual(r1.session.pinnedModel, 'mock-lite-model');
    assert.strictEqual(r1.ratchetApplied, false);

    // Turn 2: Complex architecture task -> plus (Escalation triggered!)
    const decisionTurn2: RoutingDecision = {
      targetTier: 'plus',
      confidence: 0.90,
      reason: 'Complex distributed system refactoring',
      needsSchemaValidation: false,
    };

    const r2 = sessionManager.applyRatchet(sessionId, decisionTurn2, mockModelFinder);
    assert.strictEqual(r2.finalDecision.targetTier, 'plus', 'Should allow upward escalation to plus');
    assert.strictEqual(r2.session.maxTier, 'plus');
    assert.strictEqual(r2.session.pinnedModel, 'mock-plus-model');
    assert.strictEqual(r2.ratchetApplied, true);
    // Session rewrites overwrite code+params, not just the string
    assert.strictEqual(r2.finalDecision.reasonCode, 'session.escalated');
    assert.deepStrictEqual(r2.finalDecision.reasonParams, { from: 'lite', to: 'plus' });

    // Turn 3: User says short follow-up "OK thanks" -> classified in isolation as lite
    // Monotonic Ratchet must BLOCK downgrade to lite and keep plus with pinned model!
    const decisionTurn3: RoutingDecision = {
      targetTier: 'lite',
      confidence: 0.92,
      reason: 'Casual gratitude',
      needsSchemaValidation: false,
    };

    const r3 = sessionManager.applyRatchet(sessionId, decisionTurn3, mockModelFinder);
    assert.strictEqual(r3.finalDecision.targetTier, 'plus', 'Downgrade must be blocked! Locked to plus quality');
    assert.strictEqual(r3.session.pinnedModel, 'mock-plus-model', 'Must reuse pinned model to guarantee 100% KV cache hit');
    assert.strictEqual(r3.ratchetApplied, true, 'Ratchet applied flag must be true');
    assert.strictEqual(r3.finalDecision.reasonCode, 'session.ratchet', 'Downgrade interception carries the session.ratchet code');
    assert.ok(r3.finalDecision.reason.includes('Monotonic Ratchet'));
  });

  it('should respect explicit session headers when provided by client', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
    };

    // Client passes custom header
    const resolve = resolveIR(sessionManager, req, {
      headers: { 'x-session-id': 'custom-enterprise-session-888' },
    });

    assert.strictEqual(resolve.lookupType, 'explicit_header');
    assert.strictEqual(resolve.sessionId, 'custom-enterprise-session-888');
  });

  it('adopts the affinity/underscore spellings pi sends (never a second layer)', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
    };

    // pi's chat side names the conversation with x-session-affinity; the
    // openai-format id arrives as underscore session_id. Both are layer 1, not
    // the vendor rename — a bare/affinity spelling must never read as header_fallback.
    const affinity = resolveIR(sessionManager, req, {
      headers: { 'x-session-affinity': 'pi-affinity-1' },
    });
    assert.strictEqual(affinity.lookupType, 'explicit_header');
    assert.strictEqual(affinity.sessionId, 'pi-affinity-1');

    const underscore = resolveIR(sessionManager, req, {
      headers: { session_id: 'pi-underscore-1' },
    });
    assert.strictEqual(underscore.lookupType, 'explicit_header');
    assert.strictEqual(underscore.sessionId, 'pi-underscore-1');

    // A retry under the same affinity id re-attaches to one session.
    const resend = resolveIR(sessionManager, req, {
      headers: { 'x-session-affinity': 'pi-affinity-1' },
    });
    assert.strictEqual(resend.sessionId, 'pi-affinity-1', 'Same affinity id must re-attach');
  });

  it('ignores a bare session-id that is really the per-request id', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
    };

    // pi's Codex Responses websocket transport stamps session-id AND
    // x-client-request-id with the SAME per-request value. Taking it would
    // fragment every turn into its own session, so the pair falls through.
    const perRequest = resolveIR(sessionManager, req, {
      headers: { 'session-id': 'req-777', 'x-client-request-id': 'req-777' },
    });
    assert.notStrictEqual(perRequest.lookupType, 'explicit_header', 'request-id-twin session-id is not a conversation id');
    assert.notStrictEqual(perRequest.sessionId, 'req-777');

    // A session-id that is NOT the request id stays the client's conversation
    // name (legacy clients keep working).
    const conversation = resolveIR(sessionManager, req, {
      headers: { 'session-id': 'legacy-conv-1', 'x-client-request-id': 'req-778' },
    });
    assert.strictEqual(conversation.lookupType, 'explicit_header');
    assert.strictEqual(conversation.sessionId, 'legacy-conv-1');
  });

  it('renames the cold-start mint with a generic vendor header (header_fallback)', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
    };

    const resolve = resolveIR(sessionManager, req, {
      headers: { 'x-acme-session-id': 'conv_abc123' },
    });

    assert.strictEqual(resolve.lookupType, 'header_fallback');
    assert.strictEqual(resolve.sessionId, 'conv_abc123');

    // Same harness conversation resends turn 1 (retry / re-fork): the header
    // is deterministic per conversation, so it re-attaches instead of split.
    const resend = resolveIR(sessionManager, req, {
      headers: { 'x-acme-session-id': 'conv_abc123' },
    });
    assert.strictEqual(resend.lookupType, 'header_fallback');
    assert.strictEqual(resend.sessionId, 'conv_abc123', 'Turn-1 resend under the same vendor header must re-attach');
  });

  it('matches the conversation-id vendor spelling too, but never the bare explicit forms', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
    };

    const conversationForm = resolveIR(sessionManager, req, {
      headers: { 'x-my-harness-conversation-id': 'thread-42' },
    });
    assert.strictEqual(conversationForm.lookupType, 'header_fallback');
    assert.strictEqual(conversationForm.sessionId, 'thread-42');

    // Bare forms belong to step 1 (explicit_header) — the vendor probe must
    // not shadow or re-rank them.
    const bare = resolveIR(sessionManager, req, {
      headers: { 'x-session-id': 'bare-explicit-1' },
    });
    assert.strictEqual(bare.lookupType, 'explicit_header');
    assert.strictEqual(bare.sessionId, 'bare-explicit-1');

    // Multiple vendor headers: alphabetically first lowercased name wins,
    // independent of arrival order.
    const multi = resolveIR(sessionManager, req, {
      headers: { 'x-zed-session-id': 'zed-1', 'x-app-session-id': 'app-1' },
    });
    assert.strictEqual(multi.lookupType, 'header_fallback');
    assert.strictEqual(multi.sessionId, 'app-1');
  });

  it('vendor header values claiming the reserved internal prefix or oversized are ignored', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
    };

    // `ocr-internal:` is the gateway's internal-row marker — a client claim
    // would hide the session from the console. The probe falls through to the
    // random mint (cold_start), never naming the session with the value.
    const internal = resolveIR(sessionManager, req, {
      headers: { 'x-app-session-id': 'ocr-internal:stealth' },
    });
    assert.strictEqual(internal.lookupType, 'cold_start');
    assert.ok(!internal.sessionId.startsWith('ocr-internal:'), 'reserved prefix must never become a session id');

    // Unbounded header values would persist into the snapshot and console
    // rows verbatim — >200 chars falls back to the random mint too.
    const oversized = resolveIR(sessionManager, req, {
      headers: { 'x-app-session-id': 'x'.repeat(201) },
    });
    assert.strictEqual(oversized.lookupType, 'cold_start');
    assert.ok(oversized.sessionId.length <= 29, 'fallback must be the bounded random mint');

    // Boundary: a 200-char id is accepted verbatim.
    const atCap = resolveIR(sessionManager, req, {
      headers: { 'x-app-session-id': 'a'.repeat(200) },
    });
    assert.strictEqual(atCap.lookupType, 'header_fallback');
    assert.strictEqual(atCap.sessionId, 'a'.repeat(200));

    // A guarded first header falls through to the next matching one.
    const fallthrough = resolveIR(sessionManager, req, {
      headers: { 'x-a-session-id': 'ocr-internal:x', 'x-b-session-id': 'conv_ok' },
    });
    assert.strictEqual(fallthrough.lookupType, 'header_fallback');
    assert.strictEqual(fallthrough.sessionId, 'conv_ok');
  });

  it('vendor header never overrides an anchor the resolver already holds', () => {
    const assistantReply = 'First reply.';
    const req1: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Q' }],
    };
    const resolved = resolveIR(sessionManager, req1, {
      headers: { 'x-acme-session-id': 'conv_abc123' },
    });
    assert.strictEqual(resolved.lookupType, 'header_fallback');
    registerTurn(sessionManager, resolved.sessionId, req1.messages, assistantReply);

    // Turn 2 carries the vendor header again, but the prefix chain anchor is
    // stronger evidence — it must win ("honored ONLY on the cold-start path").
    const req2: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: 'Q' },
        { role: 'assistant', content: assistantReply },
        { role: 'user', content: 'Q2' },
      ],
    };
    const turn2 = resolveIR(sessionManager, req2, {
      headers: { 'x-acme-session-id': 'conv_abc123' },
    });
    assert.strictEqual(turn2.lookupType, 'prefix_chain');
    assert.strictEqual(turn2.sessionId, resolved.sessionId);
  });

  it('ambiguity-split mint (step 8) re-attaches through the vendor header claim', () => {
    const identityA = { headers: { 'x-acme-session-id': 'conv_aaa' } };
    const identityB = { headers: { 'x-acme-session-id': 'conv_bbb' } };
    const req1: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: '继续' }],
    };

    // Two distinct conversations share the first message under one conv key.
    const a = resolveIR(sessionManager, req1, identityA);
    const b = resolveIR(sessionManager, req1, identityB);
    assert.strictEqual(a.lookupType, 'header_fallback');
    assert.strictEqual(b.lookupType, 'header_fallback');
    assert.notStrictEqual(a.sessionId, b.sessionId, 'Different vendor headers = distinct conversations');

    // Turn 2 with a REGENERATED assistant reply (byte drift → anchors miss);
    // the conv key is ambiguous (two candidates) → step 8 re-mint. The claim
    // outranks content ambiguity (same contract as step 1): A re-attaches to
    // its OWN id instead of churning to a random one — no console/archive
    // session-id split for a well-behaved client.
    const req2: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: '继续' },
        { role: 'assistant', content: 'Regenerated, byte-different reply.' },
        { role: 'user', content: 'next' },
      ],
    };
    const split = resolveIR(sessionManager, req2, identityA);
    assert.strictEqual(split.lookupType, 'header_fallback');
    assert.strictEqual(split.sessionId, a.sessionId, 'The client re-attaches to its own claimed id');
    assert.notStrictEqual(split.sessionId, b.sessionId, 'Distinct claims never cross-merge');

    // A header-less conversation re-minting at the same ambiguous key still
    // gets a random id — the no-false-merge guarantee protects content
    // identity, and headerless splits keep it.
    const headless = resolveIR(sessionManager, req2, {});
    assert.strictEqual(headless.lookupType, 'cold_start');
  });

  it('must NOT adopt a bare OpenAI request.user as the session id (user-scoped, not conversation-scoped)', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
      user: 'openai-user-guid-999',
    };

    const resolve = resolveIR(sessionManager, req);
    assert.strictEqual(resolve.lookupType, 'cold_start');
    assert.match(resolve.sessionId, /^sess_[0-9a-f]{16}$/);
    assert.notStrictEqual(resolve.sessionId, 'openai-user-guid-999');
  });

  it('must NOT collapse distinct conversations that share a constant request.user (Junie `user: primary`)', () => {
    // Junie sends its agent role as the end-user field. Before the bare-user
    // layer was removed, every conversation and every turn resolved to the
    // single session id "primary". A plain user-scoped value must never be an
    // identity: two opening turns cold-start into distinct conversations.
    const a = resolveIR(sessionManager, {
      model: 'auto',
      messages: [{ role: 'user', content: 'First task about caching' }],
      user: 'primary',
    });
    const b = resolveIR(sessionManager, {
      model: 'auto',
      messages: [{ role: 'user', content: 'Unrelated second task' }],
      user: 'primary',
    });
    assert.strictEqual(a.lookupType, 'cold_start');
    assert.strictEqual(b.lookupType, 'cold_start');
    assert.notStrictEqual(a.sessionId, b.sessionId, 'a shared user value must not merge two conversations');
    assert.notStrictEqual(a.sessionId, 'primary');
  });

  it('must NEVER merge two cold-start conversations that share the same first message', () => {
    const reqA: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: '继续' }],
    };
    const reqB: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: '继续' }],
    };

    const resolveA = resolveIR(sessionManager, reqA);
    const resolveB = resolveIR(sessionManager, reqB);

    assert.strictEqual(resolveA.lookupType, 'cold_start');
    assert.strictEqual(resolveB.lookupType, 'cold_start');
    assert.notStrictEqual(
      resolveA.sessionId,
      resolveB.sessionId,
      'Identical first messages from the same key are distinct conversations — a turn-1-shaped resend always mints; the conversation key never merges before a completed exchange'
    );
  });

  it('should extract the embedded session UUID from the Claude Code metadata.user_id convention', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
      // Claude Code sends: user_{hash}_account_{uuid}_session_{uuid}
      user: 'user_c03d325e349e0b47f2a8336e13d5eaf9d05c9efefc4806eb0b3b791d5d2bbc4e_account_7bb46d46-8baa-438c-a46c-1f53417c3f9b_session_6f978fa1-8a13-4a42-9f77-65bef0e6802f',
    };

    const resolve = resolveIR(sessionManager, req);
    assert.strictEqual(resolve.lookupType, 'embedded_user_id');
    assert.strictEqual(resolve.sessionId, 'cc_6f978fa1-8a13-4a42-9f77-65bef0e6802f');
  });

  it('should extract the session UUID from the Claude Code 2.x JSON identity payload', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
      // claude-cli/2.1.211 sends metadata.user_id as a JSON identity payload;
      // the inner session_id is the same conversation-uuid namespace (cc_).
      user: '{"device_id":"00afe3c9d2b47f6a8c51e0d9b7a3f25c8e64d1b09c7f3a25e8b4c6d9f0a1b234","account_uuid":"","session_id":"7c9e6679-7425-40de-944b-e07fc1f90ae7"}',
    };

    const resolve = resolveIR(sessionManager, req);
    assert.strictEqual(resolve.lookupType, 'embedded_user_id');
    assert.strictEqual(resolve.sessionId, 'cc_7c9e6679-7425-40de-944b-e07fc1f90ae7');
  });

  it('must NOT promote JSON user values that carry no session_id (no embedded UUID → cold start)', () => {
    const raw = '{"device_id":"00afe3c9d2b47f6a8c51e0d9b7a3f25c8e64d1b09c7f3a25e8b4c6d9f0a1b234","account_uuid":""}';
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
      user: raw,
    };

    const resolve = resolveIR(sessionManager, req);
    assert.strictEqual(resolve.lookupType, 'cold_start', 'JSON without session_id is not an embedded conversation id');
    assert.notStrictEqual(resolve.sessionId, raw);
  });

  it('must NOT promote ordinary user ids that merely contain "_session_" (loose-suffix false merge)', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Anything' }],
      user: 'corp_alice_session_workstation7',
    };

    const resolve = resolveIR(sessionManager, req);
    assert.strictEqual(resolve.lookupType, 'cold_start', 'Non-Claude-Code-shaped user values are never an id');
    assert.notStrictEqual(resolve.sessionId, 'corp_alice_session_workstation7');
  });

  it('must distinguish pure tool-call assistant turns in anchor hashes (no headless false merge)', () => {
    const u1 = 'List the files';
    const tcX = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_A', type: 'function', function: { name: 'list_files', arguments: '{}' } }],
    };
    const tcY = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_B', type: 'function', function: { name: 'read_file', arguments: '{"p":"a"}' } }],
    };

    // Session A: first turn ended in a pure tool-call.
    const rA = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }] }
    );
    const sidA = rA.sessionId;
    registerTurn(sessionManager, sidA, [{ role: 'user', content: u1 }, tcX], 'done A');

    // Session B: same first user message, different pure tool-call. Without
    // full-fidelity hashing both chains would serialize identically and share
    // every anchor key.
    const rB = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }] }
    );
    const sidB = rB.sessionId;
    registerTurn(sessionManager, sidB, [{ role: 'user', content: u1 }, tcY], 'done B');

    // Replaying each history must return its OWN session — the lossy hash
    // would have merged both onto whichever registered last.
    const replayA = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }, tcX, { role: 'user', content: 'go on' }] }
    );
    assert.strictEqual(replayA.lookupType, 'prefix_chain');
    assert.strictEqual(replayA.sessionId, sidA, 'Replay of A must not land on B');

    const replayB = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }, tcY, { role: 'user', content: 'go on' }] }
    );
    assert.strictEqual(replayB.lookupType, 'prefix_chain');
    assert.strictEqual(replayB.sessionId, sidB, 'Replay of B must not land on A');
  });

  it('should treat a harness [system, user] turn-1 shape as cold start (no assistant in history)', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'system', content: 'You are a coding agent.' },
        { role: 'user', content: 'Fix the bug' },
      ],
    };

    const resolve = resolveIR(sessionManager, req);
    assert.strictEqual(resolve.lookupType, 'cold_start');
  });

  it('should re-anchor via tail anchors when the client truncates old turns (context-window trim)', () => {
    // Build a 3-turn conversation.
    const u1 = 'What is the speed of light?';
    const a1 = 'About 299,792,458 meters per second.';
    const u2 = 'And in miles per second?';
    const a2 = 'Approximately 186,282 miles per second.';
    const u3 = 'Who measured it first?';
    const a3 = 'Ole Rømer in 1676, using Io eclipse timings.';

    const r1 = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }] }
    );
    const sid = r1.sessionId;
    registerTurn(sessionManager, sid, [{ role: 'user', content: u1 }], a1);
    registerTurn(sessionManager,
      sid,
      [{ role: 'user', content: u1 }, { role: 'assistant', content: a1 }, { role: 'user', content: u2 }],
      a2
    );
    registerTurn(sessionManager,
      sid,
      [
        { role: 'user', content: u1 }, { role: 'assistant', content: a1 },
        { role: 'user', content: u2 }, { role: 'assistant', content: a2 },
        { role: 'user', content: u3 },
      ],
      a3
    );

    // Client dropped the first two turns to fit its context window and
    // resends the trailing two exchanges plus a new prompt.
    const truncated: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: u2 },
        { role: 'assistant', content: a2 },
        { role: 'user', content: u3 },
        { role: 'assistant', content: a3 },
        { role: 'user', content: 'Thanks, cite the paper' },
      ],
    };

    const resolve = resolveIR(sessionManager, truncated);
    assert.strictEqual(resolve.lookupType, 'tail_anchor', 'Truncated history must match a registered tail window');
    assert.strictEqual(resolve.sessionId, sid, 'Truncated continuation must stay in the same session');

    // A single-exchange stub ([u3,a3,new]) no longer probes (windows are
    // length >= 3): accepted false split — it must open a FRESH session, not
    // merge into anything.
    const stub: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: u3 },
        { role: 'assistant', content: a3 },
        { role: 'user', content: 'And in dollars?' },
      ],
    };
    const stubResolve = resolveIR(sessionManager, stub);
    assert.strictEqual(stubResolve.lookupType, 'cold_start', 'Below minimum window length: fail towards split');
    assert.notStrictEqual(stubResolve.sessionId, sid);
  });

  it('should re-anchor via the conversation key when only assistant bytes were rewritten (regeneration)', () => {
    const u1 = 'Design a rate limiter.';
    const a1v1 = 'Use a token bucket...';
    const a1v2 = 'A sliding-window counter is better...'; // regenerated, different bytes

    const r1 = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }] }
    );
    const sid = r1.sessionId;
    registerTurn(sessionManager, sid, [{ role: 'user', content: u1 }], a1v1);

    // The client discarded a1v1 and resends the SAME first user message with a
    // different assistant reply (regenerated / different provider earlier).
    // The conversation key has a SINGLE unambiguous candidate → rejoin it.
    const regenerated: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: u1 },
        { role: 'assistant', content: a1v2 },
        { role: 'user', content: 'Now in Go, please.' },
      ],
    };

    const resolve = resolveIR(sessionManager, regenerated);
    assert.strictEqual(resolve.lookupType, 'conversation_key', 'Chain anchors miss on rewritten bytes; the conversation key must catch it');
    assert.strictEqual(resolve.sessionId, sid, 'Regenerated conversation stays in the same session');
  });

  it('should keep a branched continuation in the original session via chain anchors', () => {
    const u1 = 'Explain event loops.';
    const a1 = 'An event loop processes a queue...';
    const u2a = 'Compare with threads.';
    const a2 = 'Threads preempt; loops cooperate...';

    const r1 = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }] }
    );
    const sid = r1.sessionId;
    registerTurn(sessionManager, sid, [{ role: 'user', content: u1 }], a1);
    registerTurn(sessionManager,
      sid,
      [{ role: 'user', content: u1 }, { role: 'assistant', content: a1 }, { role: 'user', content: u2a }],
      a2
    );

    // The user edits/re-branches at turn 3: history keeps the shared head but
    // no registered prefix matches beyond it — the head-prefix chain anchor
    // still identifies the conversation.
    const branched: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: u1 },
        { role: 'assistant', content: a1 },
        { role: 'user', content: u2a },
        { role: 'assistant', content: a2 },
        { role: 'user', content: 'Actually, compare with goroutines instead.' },
      ],
    };

    const resolve = resolveIR(sessionManager, branched);
    assert.strictEqual(resolve.lookupType, 'prefix_chain');
    assert.strictEqual(resolve.sessionId, sid);
  });

  it('must split (not false-merge) when the conversation key is ambiguous — two live sessions share a first message', () => {
    const hi = 'hi';
    const rA = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: hi }] }
    );
    const sidA = rA.sessionId;
    registerTurn(sessionManager, sidA, [{ role: 'user', content: hi }], 'Reply A');

    // Conversation B starts with the byte-identical first message (a turn-1
    // shaped resend → always a distinct mint).
    const rB = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: hi }] }
    );
    const sidB = rB.sessionId;
    assert.notStrictEqual(sidA, sidB);
    registerTurn(sessionManager, sidB, [{ role: 'user', content: hi }], 'Reply B');

    // A continues with rewritten assistant bytes: chain/tail anchors miss and
    // the conversation key is now ambiguous (claimed by both A and B). It must
    // cold start — attaching to sidB would be a false merge.
    const cont: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: hi },
        { role: 'assistant', content: 'Rewritten reply bytes' },
        { role: 'user', content: 'next' },
      ],
    };
    const resolve = resolveIR(sessionManager, cont);
    assert.strictEqual(resolve.lookupType, 'cold_start', 'Ambiguous conversation key must not re-anchor');
    assert.notStrictEqual(resolve.sessionId, sidB, 'Must never merge into the other conversation');
    assert.notStrictEqual(resolve.sessionId, sidA, 'And never silently pick the first');
  });

  it('RE-ANCHORS a tool-call chain across client byte drift (the production 25-turn cascade)', () => {
    // The gateway's response carries the FULL tool-call object (pretty-printed
    // arguments, "type":"function"); the harness resends it re-serialized
    // (stripped "type", compacted argument JSON). Raw-object hashing missed
    // EVERY such boundary, so the whole tool loop re-minted a fresh session
    // each turn. The canonical serializer absorbs the drift so chain anchors
    // still hit.
    const u1 = 'Inspect the task state machine.';
    const gatewayAssistant = {
      role: 'assistant',
      content: '我先摸清代码。\n\n',
      tool_calls: [
        {
          id: 'call_0b13',
          type: 'function',
          function: { name: 'todo_write', arguments: '{\n  "todos": [ { "content": "定位状态流转", "status": "in_progress" } ]\n}' },
        },
      ],
    };

    const r1 = resolveIR(sessionManager, { model: 'auto', messages: [{ role: 'user', content: u1 }] });
    const sid = r1.sessionId;
    // Gateway registers the completed turn with the full assistant message
    // object (content + tool_calls) — NOT a content-only string.
    registerTurn(sessionManager, sid, [{ role: 'user', content: u1 }], gatewayAssistant);

    // Client resends the assistant turn re-serialized: no "type", compacted
    // (semantically identical) arguments JSON, plus a tool result.
    const resentAssistant = {
      role: 'assistant',
      content: '我先摸清代码。\n\n',
      tool_calls: [
        { id: 'call_0b13', function: { name: 'todo_write', arguments: '{"todos":[{"content":"定位状态流转","status":"in_progress"}]}' } },
      ],
    };
    const turn2: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: u1 },
        resentAssistant,
        { role: 'tool', tool_call_id: 'call_0b13', content: 'Updated todo list.' },
        { role: 'user', content: 'continue' },
      ],
    };

    const resolve = resolveIR(sessionManager, turn2, { keyId: 'app-1' });
    assert.strictEqual(resolve.sessionId, sid, 'Tool-call byte drift must NOT split the session');
    assert.ok(
      resolve.lookupType === 'prefix_chain' || resolve.lookupType === 'tail_anchor',
      `Expected an anchor rejoin, got ${resolve.lookupType}`
    );
  });

  it('conversation key survives a gateway restart when persisted (disk snapshot reload)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-sess-'));
    const file = path.join(dir, 'sessions.json');
    try {
      const u1 = 'Persist me across restarts.';
      const mgr1 = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
      const r1 = resolveIR(mgr1, { model: 'auto', messages: [{ role: 'user', content: u1 }] }, { keyId: 'app-9' });
      const sid = r1.sessionId;
      // A regenerated (rewritten) assistant reply makes chain/tail anchors miss;
      // the conversation key must catch it — even from a fresh process.
      registerTurn(mgr1, sid, [{ role: 'user', content: u1 }], 'original reply bytes');
      mgr1.flushPersist();

      const mgr2 = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
      const regenerated = sessionRegen(u1, 'totally different regenerated reply', 'follow-up');
      const resolve = resolveIR(mgr2, regenerated, { keyId: 'app-9' });
      assert.strictEqual(resolve.lookupType, 'conversation_key');
      assert.strictEqual(resolve.sessionId, sid, 'Reloaded anchors/keys must rejoin the pre-restart session');
    } finally {
      rmrf(dir);
    }
  });

  it('counts bypass (combo) turns per session so the console detail table numbers them 1,2,3…', () => {
    const sid = 'cc_bypass-counter-test';
    assert.strictEqual(sessionManager.recordBypassTurn(sid), 1, 'first combo turn = #1');
    assert.strictEqual(sessionManager.recordBypassTurn(sid), 2, 'second combo turn = #2');
    assert.strictEqual(sessionManager.recordBypassTurn(sid), 3, 'third combo turn = #3');
    assert.strictEqual(sessionManager.recordBypassTurn('cc_other-session'), 1, 'independent per-session counters');
    assert.strictEqual(sessionManager.recordBypassTurn(sid), 4, 'original session keeps its own sequence');
  });

  it('bypass turn counter survives a gateway restart (persisted snapshot reload)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-sess-'));
    const file = path.join(dir, 'sessions.json');
    try {
      const sid = 'cc_bypass-restart-test';
      const mgr1 = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
      mgr1.recordBypassTurn(sid);
      mgr1.recordBypassTurn(sid);
      mgr1.flushPersist();

      const mgr2 = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
      assert.strictEqual(mgr2.recordBypassTurn(sid), 3, 'post-restart combo turn continues at #3, not #1');
    } finally {
      rmrf(dir);
    }
  });

  it('deleting a session clears its bypass turn counter', () => {
    const sid = 'cc_bypass-delete-test';
    sessionManager.recordBypassTurn(sid);
    sessionManager.recordBypassTurn(sid);
    sessionManager.deleteSession(sid);
    assert.strictEqual(sessionManager.recordBypassTurn(sid), 1, 'counter restarts after the session is deleted');
  });

  it('bulk clear wipes every per-session counter, like deleteSession (no orphan state)', () => {
    const sid = 'cc_bulk-clear-test';
    sessionManager.recordBypassTurn(sid);
    sessionManager.recordBypassTurn(sid);
    sessionManager.allocateTurnIndex(sid, inputOf([{ role: 'user', content: 'hi' }]));
    assert.strictEqual(sessionManager.turnHighWaterOf(sid), 1, 'precondition: turn high-water advanced');

    sessionManager.clear();

    assert.strictEqual(sessionManager.turnHighWaterOf(sid), 0, 'turn high-water dies with the session');
    assert.strictEqual(sessionManager.recordBypassTurn(sid), 1, 'bypass counter restarts after a bulk clear');
  });

  it('bulk clear leaves no orphan counters in the persisted snapshot', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-sess-'));
    const file = path.join(dir, 'sessions.json');
    try {
      const sid = 'cc_bulk-clear-persist';
      const mgr = new SessionManager({ enabled: true, strategy: 'monotonic' }, file);
      mgr.recordBypassTurn(sid);
      mgr.allocateTurnIndex(sid, inputOf([{ role: 'user', content: 'hi' }]));
      mgr.flushPersist();
      const before = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(before.bypassTurns[sid], 1, 'precondition: counter reached the snapshot');
      assert.ok(before.turnCounters[sid], 'precondition: turn counter reached the snapshot');

      mgr.clear();
      mgr.flushPersist();

      const after = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(after.bypassTurns, {}, 'no bypass counters survive the clear');
      assert.deepStrictEqual(after.turnCounters, {}, 'no turn counters survive the clear');
    } finally {
      rmrf(dir);
    }
  });

  it('scopes the conversation key to the API-key identity (same message, different key = different session)', () => {
    const u1 = 'Shared opening.';
    const a1 = 'reply';
    const rK1 = resolveIR(sessionManager, { model: 'auto', messages: [{ role: 'user', content: u1 }] }, { keyId: 'key-A' });
    registerTurn(sessionManager, rK1.sessionId, [{ role: 'user', content: u1 }], a1);

    // Same first user message, DIFFERENT api key: the content key differs, so
    // a regenerated continuation under key-B must NOT join key-A's session.
    const regenB = sessionRegen(u1, 'different reply', 'next');
    const resolveB = resolveIR(sessionManager, regenB, { keyId: 'key-B' });
    assert.strictEqual(resolveB.lookupType, 'cold_start', 'Different API key → different conversation key → no cross-key merge');
    assert.notStrictEqual(resolveB.sessionId, rK1.sessionId);
  });

  it('attaches immutable birth origin metadata (first-write-wins)', () => {
    const r = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: 'origin test' }] }
    );
    const sid = r.sessionId;
    sessionManager.applyRatchet(sid, {
      targetTier: 'lite',
      confidence: 0.9,
      reason: 'test',
      needsSchemaValidation: false,
    }, mockModelFinder);
    sessionManager.attachOrigin(sid, { wire: 'openai-chat', lookupType: r.lookupType }, '1.2.3.4', 'origin test');
    // A later attach with different values must be ignored (no metadata drift).
    sessionManager.attachOrigin(sid, { wire: 'anthropic-messages', lookupType: 'prefix_chain' }, '9.9.9.9', 'HACK');

    const s = sessionManager.getSession(sid)!;
    assert.deepStrictEqual(s.origin, { wire: 'openai-chat', lookupType: 'cold_start', clientIp: '1.2.3.4' });
    assert.strictEqual(s.firstUserMessage, 'origin test');
  });

  it('should purge anchor keys on deleteSession so the conversation cannot re-anchor', () => {
    const u1 = 'Delete me later.';
    const a1 = 'Done.';

    const r1 = resolveIR(sessionManager,
      { model: 'auto', messages: [{ role: 'user', content: u1 }] }
    );
    const sid = r1.sessionId;
    // Materialize the session object the way real traffic does (applyRatchet
    // runs between resolve and registration on every request).
    sessionManager.applyRatchet(sid, {
      targetTier: 'lite',
      confidence: 0.9,
      reason: 'test',
      needsSchemaValidation: false,
    }, (tier) => ({
      id: `mock-${tier}-model`,
      provider: `provider-${tier}`,
      realModel: `real-${tier}`,
      pricing: { input: 1, cacheRead: 0.1, output: 2 },
      supportsStreaming: true,
      supportsTools: true,
      supportsJsonSchema: true,
    }));
    registerTurn(sessionManager, sid, [{ role: 'user', content: u1 }], a1);
    assert.strictEqual(sessionManager.deleteSession(sid), true);

    // A continuing client (full history, one exchange) must NOT re-link to the
    // deleted session: chain, tail AND conversation-key entries were all purged.
    const continuation: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        { role: 'user', content: u1 },
        { role: 'assistant', content: a1 },
        { role: 'user', content: 'Again?' },
      ],
    };
    const resolve = resolveIR(sessionManager, continuation);
    assert.strictEqual(resolve.lookupType, 'cold_start', 'Deleted session must not be re-anchorable');
    assert.notStrictEqual(resolve.sessionId, sid);
  });

  it('reconciles divergent client ids into ONE conversation and remembers every loser', () => {
    const header = 'cc_header-owner';
    const embedded = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
    const both = {
      model: 'auto' as const,
      user: JSON.stringify({ session_id: embedded }),
      messages: [{ role: 'user' as const, content: 'one conversation, two ids' }],
    };

    const first = resolveIR(sessionManager, both, {
      headers: { 'x-session-id': header },
    });
    assert.strictEqual(first.sessionId, header, 'header claim wins when neither id exists');

    // A later request carrying only the loser must attach to the winner through
    // the alias table, never cold-start a split.
    const loserOnly = resolveIR(sessionManager, both, {});
    assert.strictEqual(loserOnly.sessionId, header, 'embedded loser redirects to the reconciled session');
    assert.strictEqual(loserOnly.lookupType, 'explicit_header');
  });

  it('scopes a client-named id by API key: same id, two applications, two ratchets', () => {
    const id = 'shared-conversation-id';
    const decision: RoutingDecision = {
      targetTier: 'plus',
      confidence: 0.9,
      reason: 'scope test',
      needsSchemaValidation: false,
    };

    const a = sessionManager.applyRatchet(id, decision, mockModelFinder, { keyId: 'key-A' });
    const b = sessionManager.applyRatchet(id, decision, mockModelFinder, { keyId: 'key-B' });
    assert.strictEqual(a.session.keyId, 'key-A');
    assert.strictEqual(b.session.keyId, 'key-B');
    assert.notStrictEqual(a.session, b.session, 'two key scopes never share session state');
    assert.strictEqual(sessionManager.getSession(id, 'key-A')?.keyId, 'key-A');
    assert.strictEqual(sessionManager.getSession(id, 'key-B')?.keyId, 'key-B');
  });

  it('never adopts a request-scoped utility id back as a conversation', () => {
    // The response header echoes `sess_util_<request>`; a client replaying it
    // as its own session id must still cold-start a real session.
    const resolved = resolveIR(sessionManager, {
      model: 'auto',
      messages: [{ role: 'user', content: 'echoed helper scope' }],
    }, {
      headers: { 'x-session-id': 'sess_util_deadbeef' },
    });
    assert.strictEqual(resolved.lookupType, 'cold_start');
    assert.notStrictEqual(resolved.sessionId, 'sess_util_deadbeef');
  });

  it('derives a subagent session from parent + agent id and keeps the parent as a placeholder', () => {
    const req: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'spawn a subagent' }],
    };
    const child = resolveIR(sessionManager, req, {
      keyId: 'app-1',
      headers: {
        'x-session-id': 'parent-conversation',
        'x-agent-id': 'reviewer-1',
      },
    });
    assert.strictEqual(child.lookupType, 'agent_scope');
    assert.strictEqual(child.parentSessionId, 'parent-conversation');
    assert.strictEqual(child.rootSessionId, 'parent-conversation');
    assert.strictEqual(child.agentId, 'reviewer-1');
    assert.match(child.sessionId, /^sess_[0-9a-f]{16}$/);

    const parentPlaceholder = sessionManager.getSession('parent-conversation', 'app-1');
    assert.strictEqual(parentPlaceholder?.placeholder, true);
    assert.strictEqual(parentPlaceholder?.requestCount, 0);

    const childRatchet = sessionManager.applyRatchet(child.sessionId, {
      targetTier: 'ultra',
      confidence: 0.9,
      reason: 'child work',
      needsSchemaValidation: false,
    }, mockModelFinder, {
      keyId: 'app-1',
      parentSessionId: child.parentSessionId,
      rootSessionId: child.rootSessionId,
      agentId: child.agentId,
      agentRole: 'subagent',
    });
    assert.strictEqual(childRatchet.session.maxTier, 'ultra');
    assert.strictEqual(childRatchet.session.agentRole, 'subagent');
    assert.strictEqual(
      sessionManager.getSession('parent-conversation', 'app-1')?.maxTier,
      'lite',
      'child escalation never touches the parent ceiling'
    );
  });

  it('links declared subagent threads across harness header conventions', () => {
    const openai = { model: 'auto' as const, messages: [{ role: 'user' as const, content: 'spawn' }] };
    const cases: Array<{
      harness: string;
      request: ChatCompletionRequest;
      headers: Record<string, string>;
      sessionId: string | RegExp;
      parent: string;
    }> = [
      {
        harness: 'claude-code',
        request: openai,
        headers: {
          'x-claude-code-session-id': 'cc_main_thread',
          'x-claude-code-agent-id': 'explore-1',
          'x-claude-code-parent-agent-id': 'lead-1',
        },
        sessionId: /^sess_[0-9a-f]{16}$/,
        parent: 'cc_main_thread',
      },
      {
        harness: 'codex',
        request: openai,
        headers: {
          'thread-id': 'codex_child_thread',
          'x-codex-parent-thread-id': 'codex_parent_thread',
        },
        sessionId: 'codex_child_thread',
        parent: 'codex_parent_thread',
      },
      {
        harness: 'codex-metadata',
        request: openai,
        headers: {
          'thread-id': 'codex_meta_child',
          'x-codex-turn-metadata': JSON.stringify({ parent_thread_id: 'codex_meta_parent' }),
        },
        sessionId: 'codex_meta_child',
        parent: 'codex_meta_parent',
      },
      {
        harness: 'opencode',
        request: openai,
        headers: {
          'x-opencode-session-id': 'ses_opencode_child',
          'x-opencode-parent-session-id': 'opencode_parent',
          'x-parent-session-id': 'opencode_parent',
          'x-session-id': 'opencode_parent',
          'x-opencode-session': 'opencode_parent',
        },
        sessionId: 'ses_opencode_child',
        parent: 'opencode_parent',
      },
      {
        harness: 'dsh',
        request: openai,
        headers: {
          'x-deepseek-harness-session-id': 'dsh_child_session',
          'x-deepseek-harness-session-type': 'subagent',
          'x-deepseek-harness-subagent-parent-session-id': 'dsh_parent_session',
        },
        sessionId: 'dsh_child_session',
        parent: 'dsh_parent_session',
      },
    ];

    for (const c of cases) {
      const child = resolveIR(sessionManager, c.request, { keyId: 'harness-key', headers: c.headers });
      assert.strictEqual(child.agentRole, 'subagent', `${c.harness}: child role`);
      assert.strictEqual(child.parentSessionId, c.parent, `${c.harness}: parent link`);
      if (typeof c.sessionId === 'string') assert.strictEqual(child.sessionId, c.sessionId, c.harness);
      else assert.match(child.sessionId, c.sessionId, `${c.harness}: derived child id`);
      assert.strictEqual(
        sessionManager.getSession(c.parent, 'harness-key')?.placeholder,
        true,
        `${c.harness}: parent kept as placeholder`
      );
      // A later turn carrying the same declaration reattaches to the branch.
      const again = resolveIR(sessionManager, c.request, { keyId: 'harness-key', headers: c.headers });
      assert.strictEqual(again.sessionId, child.sessionId, `${c.harness}: sticky identity`);
    }
  });

  it('keeps main conversations main across harness id headers', () => {
    const request: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'main conversation' }],
    };
    const cases: Array<[string, Record<string, string>, string]> = [
      ['claude-code', { 'x-claude-code-session-id': 'cc_main' }, 'cc_main'],
      ['opencode', { 'x-opencode-session-id': 'ses_opencode_main', 'x-session-id': 'opencode_main', 'x-opencode-session': 'opencode_main' }, 'ses_opencode_main'],
      ['cline', { 'x-task-id': 'cline_task' }, 'cline_task'],
      ['zed', { 'thread-id': 'zed_thread' }, 'zed_thread'],
      ['pi', { 'x-session-affinity': 'pi_conversation' }, 'pi_conversation'],
      ['grok', { 'x-grok-session-id': 'grok_main', 'x-grok-conv-id': 'grok_main', 'x-grok-agent-id': 'grok_turn_agent' }, 'grok_main'],
      ['codex', { 'thread-id': 'codex_main' }, 'codex_main'],
      ['dsh', { 'x-deepseek-harness-session-id': 'dsh_session-1' }, 'dsh_session-1'],
      ['goose', { 'agent-session-id': 'goose_main' }, 'goose_main'],
      ['mcode', { 'x-mavis-session-id': 'mcode_main' }, 'mcode_main'],
      ['copilot', { 'x-agent-task-id': 'copilot_task' }, 'copilot_task'],
      ['iflow', { 'session-id': 'iflow_session', 'conversation-id': 'iflow_conv' }, 'iflow_session'],
      ['workbuddy', { 'x-conversation-id': 'workbuddy_conv' }, 'workbuddy_conv'],
    ];
    for (const [harness, headers, expected] of cases) {
      const resolved = resolveIR(sessionManager, request, { headers });
      assert.strictEqual(resolved.sessionId, expected, harness);
      assert.strictEqual(resolved.agentRole, 'main', `${harness}: no agent header means main`);
      assert.strictEqual(resolved.parentSessionId, undefined, `${harness}: main has no parent`);
      // The same wire claim on the next turn is the same conversation.
      const again = resolveIR(sessionManager, request, { headers });
      assert.strictEqual(again.sessionId, resolved.sessionId, `${harness}: sticky identity`);
      assert.strictEqual(again.agentRole, 'main', `${harness}: still main`);
    }
  });


  it('marks a dsh subagent from its class header without inventing a parent', () => {
    const request: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'child work without a creator id' }],
    };
    const headers = {
      'x-deepseek-harness-session-id': 'dsh_class_only_child',
      'x-deepseek-harness-session-type': 'subagent',
    };
    const resolved = resolveIR(sessionManager, request, { keyId: 'dsh-key', headers });
    assert.strictEqual(resolved.sessionId, 'dsh_class_only_child');
    assert.strictEqual(resolved.agentRole, 'subagent', 'class header marks the branch');
    assert.strictEqual(resolved.parentSessionId, undefined, 'no creator id means no guessed parent');
    const again = resolveIR(sessionManager, request, { keyId: 'dsh-key', headers });
    assert.strictEqual(again.sessionId, resolved.sessionId, 'class-marked child stays sticky');
  });

  it('treats Grok session and conv as one conversation, with no false parent link', () => {
    const request: ChatCompletionRequest = { model: 'auto', messages: [{ role: 'user', content: 'grok turn' }] };
    // A Grok turn sends session and conv alike, plus a per-request agent id.
    const turn = resolveIR(sessionManager, request, {
      keyId: 'grok-key',
      headers: {
        'x-grok-session-id': 'grok_lead',
        'x-grok-conv-id': 'grok_lead',
        'x-grok-agent-id': 'grok_request_agent',
        'x-grok-turn-idx': '1',
      },
    });
    assert.strictEqual(turn.sessionId, 'grok_lead');
    assert.strictEqual(turn.agentRole, 'main', 'the agent id is not a branch marker');
    assert.strictEqual(turn.parentSessionId, undefined);

    // A subagent is its own session, not a child of the lead on the wire.
    const child = resolveIR(sessionManager, request, {
      keyId: 'grok-key',
      headers: { 'x-grok-session-id': 'grok_child', 'x-grok-conv-id': 'grok_child' },
    });
    assert.strictEqual(child.sessionId, 'grok_child');
    assert.strictEqual(child.agentRole, 'main');
    assert.strictEqual(child.parentSessionId, undefined, 'Grok sends no parent signal');

    // The post-turn summary names the lead but its own conv id; it is a
    // helper call, never a turn of the conversation.
    const summaryHeaders = {
      'x-grok-session-id': 'grok_lead',
      'x-grok-conv-id': 'turn-summary-13e02e3a',
    };
    const summary = resolveIR(sessionManager, request, { keyId: 'grok-key', headers: summaryHeaders });
    assert.strictEqual(summary.sessionId, 'grok_lead');
    assert.strictEqual(summary.agentRole, 'main');
    assert.strictEqual(summary.parentSessionId, undefined);
    const purpose = classifyRequestPurpose(toIR(request), summaryHeaders, 'grok');
    assert.strictEqual(purpose.purpose, 'other');
    assert.strictEqual(purpose.stateful, false, 'a Grok summary allocates no turn and touches no ratchet');
  });

  it('keeps headerless Kimi conversations sticky through the content ladder', () => {
    const first: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'Kimi opens a conversation with no wire identity.' }],
    };
    const opened = resolveIR(sessionManager, first);
    assert.strictEqual(opened.lookupType, 'cold_start');
    const reply = 'Kimi answers on the same conversation.';
    registerTurn(sessionManager, opened.sessionId, first.messages, reply);
    const second: ChatCompletionRequest = {
      model: 'auto',
      messages: [
        ...first.messages,
        { role: 'assistant', content: reply },
        { role: 'user', content: 'And the next question.' },
      ],
    };
    const continued = resolveIR(sessionManager, second);
    assert.strictEqual(continued.lookupType, 'prefix_chain');
    assert.strictEqual(continued.sessionId, opened.sessionId, 'Kimi sticks by content, not a header');
  });
  it('links a client-named child thread to its declared parent even without an agent id', () => {
    const resolved = resolveIR(sessionManager, {
      model: 'auto',
      messages: [{ role: 'user', content: 'delegated work' }],
    }, {
      headers: {
        session_id: 'codex_named_child',
        'x-codex-parent-thread-id': 'codex_named_parent',
      },
    });
    assert.strictEqual(resolved.sessionId, 'codex_named_child');
    assert.strictEqual(resolved.agentRole, 'subagent');
    assert.strictEqual(resolved.parentSessionId, 'codex_named_parent');
  });

  it('adopts the OMP body prompt-cache key when no header names the conversation', () => {
    const request: ChatCompletionRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'omp main turn' }],
      prompt_cache_key: 'omp_session_cache_1',
    };
    const resolved = resolveIR(sessionManager, request, { headers: {} });
    assert.strictEqual(resolved.sessionId, 'omp_session_cache_1');
    assert.strictEqual(resolved.agentRole, 'main');
    const again = resolveIR(sessionManager, request, { headers: {} });
    assert.strictEqual(again.sessionId, resolved.sessionId, 'cache key is sticky across turns');
  });

  it('classifies helper prompts as non-stateful and lets tools veto a template match', () => {
    const title = toIR({
      model: 'auto',
      messages: [
        { role: 'system', content: 'Generate a concise sentence-case title for this conversation.' },
        { role: 'user', content: 'fix the cache bug' },
      ],
    });
    const verdict = classifyRequestPurpose(title, undefined, 'claude-code');
    assert.strictEqual(verdict.purpose, 'title');
    assert.strictEqual(verdict.stateful, false);

    // Wire-level helper signals do not depend on prompt text.
    const dshCompact = classifyRequestPurpose(title, { 'x-deepseek-harness-compact': '1' }, 'dsh');
    assert.strictEqual(dshCompact.purpose, 'compaction');
    assert.strictEqual(dshCompact.stateful, false);
    const claudeSide = classifyRequestPurpose(title, { 'x-claude-code-request-class': 'side_reply' }, 'claude-code');
    assert.strictEqual(claudeSide.purpose, 'other');
    assert.strictEqual(claudeSide.stateful, false);
    const claudeMain = classifyRequestPurpose(title, { 'x-claude-code-request-class': 'main' }, 'claude-code');
    assert.strictEqual(claudeMain.stateful, true, 'main is still a conversation turn');

    const claudeGuard = toIR({
      model: 'plus',
      messages: [
        { role: 'system', content: 'You are the stage-1 blocking guard.' },
        {
          role: 'user',
          content: 'Err on the side of blocking. Stage 1 does NOT apply user intent or ALLOW exceptions.',
        },
      ],
    });
    const guardVerdict = classifyRequestPurpose(claudeGuard, undefined, 'claude-code');
    assert.strictEqual(guardVerdict.purpose, 'classification');
    assert.strictEqual(guardVerdict.stateful, false, 'a blocking guard allocates no turn');

    const ompTitle = toIR({
      model: 'auto',
      messages: [
        {
          role: 'system',
          content: 'You name coding-agent sessions. Write a 3-6 word title for the task in the next message.',
        },
        { role: 'user', content: '<user>\nfix the cache bug\n</user>' },
      ],
    });
    const ompVerdict = classifyRequestPurpose(ompTitle, undefined, 'omp');
    assert.strictEqual(ompVerdict.purpose, 'title');
    assert.strictEqual(ompVerdict.stateful, false, 'an omp title call allocates no turn');

    const toolTurn = toIR({
      model: 'auto',
      messages: [
        { role: 'system', content: 'Generate a concise sentence-case title for this conversation.' },
        { role: 'user', content: 'fix the cache bug' },
      ],
      tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
    });
    assert.strictEqual(
      classifyRequestPurpose(toolTurn, undefined, 'claude-code').stateful,
      true,
      'a request offering tools is an agent turn even with a title-shaped prompt'
    );
  });
});


describe('pinsModels — whether a ratchet pin is actually served', () => {
  it('is true only when sessions are enabled and not stateless', () => {
    assert.strictEqual(new SessionManager({ enabled: true, strategy: 'monotonic' }).pinsModels(), true);
    assert.strictEqual(new SessionManager({ enabled: true, strategy: 'sticky' }).pinsModels(), true);
    assert.strictEqual(new SessionManager({ enabled: true, strategy: 'stateless' }).pinsModels(), false);
    assert.strictEqual(new SessionManager({ enabled: false, strategy: 'monotonic' }).pinsModels(), false);
  });

  it('is false for the defaults only when sessions are disabled', () => {
    assert.strictEqual(new SessionManager().pinsModels(), true);
    assert.strictEqual(new SessionManager({ enabled: false }).pinsModels(), false);
  });
});

// Helpers (module scope) ----------------------------------------------------

function sessionRegen(u1: string, assistantBytes: string, followup: string): ChatCompletionRequest {
  return {
    model: 'auto',
    messages: [
      { role: 'user', content: u1 },
      { role: 'assistant', content: assistantBytes },
      { role: 'user', content: followup },
    ],
  };
}

// Windows-safe cleanup: rmSync on a temp dir right after writes can EBUSY —
// retry a few times and never let teardown fail the file.
function rmrf(dir: string): void {
  for (let i = 0; i < 5; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      /* retry */
    }
  }
}
