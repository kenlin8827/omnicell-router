import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config/index.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import type { ChatCompletionRequest, ChatCompletionMessage } from '../../src/types/openai.js';
import { processIR } from '../helpers/ir.js';

/**
 * The fixed-prefix measurement reaches the trace plane and the session
 * aggregate, and reaches them HONESTLY:
 *
 *  - a served request stamps the bytes it actually carried (instructions + tool
 *    definitions), so the console can show an operator what share of the prompt
 *    is a prefix re-sent on every request;
 *  - the aggregate sums them and counts the traces that reported one, so the
 *    console divides over the SAME subset — a trace written before the fields
 *    existed leaves `fixedPrefixTurns` behind rather than contributing a `0` that
 *    would silently read as "this request sent no prefix";
 *  - `0` / `0` therefore means UNMEASURED. It is not a claim about overhead.
 */

const TOOLS: ChatCompletionRequest['tools'] = [{
  type: 'function',
  function: {
    name: 'Read',
    description: 'read a file',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
  },
}];

const config = loadConfig();
const registry = new ProviderRegistry(config, true); // mockMode
const orchestrator = new PipelineOrchestrator(config, registry, new FinOpsTracker());

const user = (text: string): ChatCompletionMessage => ({ role: 'user', content: text });
const assistant = (text: string): ChatCompletionMessage => ({ role: 'assistant', content: text });

async function turn(messages: ChatCompletionMessage[]) {
  const req: ChatCompletionRequest = { model: 'auto', messages, tools: TOOLS };
  return processIR(orchestrator, req);
}

function lastTrace() {
  return orchestrator.getTraceTracker().getRecentTraces({ limit: 1 }).data[0];
}

describe('trace fixed-prefix bytes', () => {
  it('stamps the instruction and tool bytes a served request carried, and the session sums them', async () => {
    const r1 = await turn([{ role: 'system', content: 'You are a coding agent.' }, user('第一个问题')]);
    assert.ok(r1.sessionId);
    const first = lastTrace();
    assert.equal(first?.request.systemPromptBytes, 'You are a coding agent.'.length);
    // The tool definitions are re-serialized from the canonical IR, so the exact
    // byte count belongs to `prefixBytesOf`'s own test; here the trace only has
    // to show that a request carrying tools reports a non-zero tool prefix.
    assert.ok((first?.request.toolsSchemaBytes ?? 0) > 0);

    // A second turn in the same conversation: the aggregate counts BOTH
    // measured traces and sums their prefixes.
    await turn([
      { role: 'system', content: 'You are a coding agent.' },
      user('第一个问题'),
      assistant('mock reply'),
      user('第二个问题'),
    ]);
    const second = lastTrace();
    const aggregate = orchestrator.getTraceTracker().getSessionAggregates(r1.sessionId);
    assert.equal(aggregate.fixedPrefixTurns, 2);
    assert.equal(
      aggregate.fixedPrefixBytes,
      (first?.request.systemPromptBytes ?? 0) + (first?.request.toolsSchemaBytes ?? 0)
        + (second?.request.systemPromptBytes ?? 0) + (second?.request.toolsSchemaBytes ?? 0),
    );
    assert.ok(aggregate.fixedPrefixBytes > 0);
    const legacy = structuredClone(first);
    delete legacy.request.systemPromptBytes;
    delete legacy.request.toolsSchemaBytes;
    legacy.finops.inputTokens = 12345;
    const tracker = orchestrator.getTraceTracker();
    tracker.record(legacy);
    const mixed = tracker.getSessionAggregates(r1.sessionId);
    assert.equal(mixed.inputTokens, aggregate.inputTokens + 12345);
    assert.equal(mixed.fixedPrefixInputTokens, aggregate.inputTokens);
  });

  it('answers unmeasured (0 / 0) for a session with no traces — never a zero-overhead claim', () => {
    const aggregate = orchestrator.getTraceTracker().getSessionAggregates('sess_never_existed');
    assert.equal(aggregate.fixedPrefixTurns, 0);
    assert.equal(aggregate.fixedPrefixBytes, 0);
    assert.equal(aggregate.droppedCacheTurns, 0);
    assert.equal(aggregate.strippedSignatureTurns, 0);
  });

  it('sums dropped cache markers over the traces that dropped one (ADR-0053)', async () => {
    await turn([user('drop one')]);
    const base = lastTrace()!;
    const tracker = orchestrator.getTraceTracker();
    const sessionId = 'sess_dropped_markers';
    // Two traces that dropped markers, and one that carried none: the SUM is 3
    // over 2 turns, so a session that never dropped a marker cannot read as
    // "0 dropped" on a row that claims to count drops.
    tracker.record({ ...base, id: 'trace_dropped_1', sessionId, request: { ...base.request, droppedCacheMarkers: 2 } } as never);
    tracker.record({ ...base, id: 'trace_dropped_2', sessionId, request: { ...base.request, droppedCacheMarkers: 1 } } as never);
    tracker.record({ ...base, id: 'trace_dropped_3', sessionId, request: { ...base.request } } as never);
    const aggregate = tracker.getSessionAggregates(sessionId);
    assert.equal(aggregate.droppedCacheMarkers, 3);
    assert.equal(aggregate.droppedCacheTurns, 2);
  });

  it('sums stripped signatures over the traces that stripped one (ADR-0033 amendment)', async () => {
    await turn([user('strip one')]);
    const base = lastTrace()!;
    const tracker = orchestrator.getTraceTracker();
    const sessionId = 'sess_stripped_signatures';
    tracker.record({ ...base, id: 'trace_stripped_1', sessionId, execution: { ...base.execution, strippedSignatures: 2 } } as never);
    tracker.record({ ...base, id: 'trace_stripped_2', sessionId, execution: { ...base.execution, strippedSignatures: 1 } } as never);
    tracker.record({ ...base, id: 'trace_stripped_3', sessionId, execution: { ...base.execution } } as never);
    const aggregate = tracker.getSessionAggregates(sessionId);
    assert.equal(aggregate.strippedSignatures, 3);
    assert.equal(aggregate.strippedSignatureTurns, 2);
  });
});
