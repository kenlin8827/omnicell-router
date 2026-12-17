import { planCacheMarkers } from '../../src/ir/cache-markers.js';
import { describe, expect, test } from 'bun:test';
import { anthropicRequestToIR } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToResponsesPayload, responsesRequestToIR } from '../../src/ir/adapters/openai-responses.js';
import { IrUnsupportedError } from '../../src/ir/errors.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import type { ModelRegistration } from '../../src/config/types.js';

const model = { id: 'm1', upstreamModel: 'up-model-1' } as unknown as ModelRegistration;
const ephemeral = { type: 'ephemeral' };

/** Every `prompt_cache_breakpoint` in a Responses payload, by exact wire position. */
function breakpointPositions(input: unknown): string[] {
  const positions: string[] = [];
  (input as Record<string, unknown>[]).forEach((item, index) => {
    if (item.prompt_cache_breakpoint) positions.push(`item[${index}]:${String(item.type)}`);
    const content = item.content;
    if (!Array.isArray(content)) return;
    content.forEach((part, partIndex) => {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).prompt_cache_breakpoint) {
        positions.push(`item[${index}]:${String(item.type)}.part[${partIndex}]`);
      }
    });
  });
  return positions;
}

const transcript = {
  model: 'auto',
  max_tokens: 64,
  system: [{ type: 'text', text: 'sys' }],
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'hi', cache_control: ephemeral }] },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'calling' },
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { p: 1 }, cache_control: ephemeral },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'body' }], cache_control: ephemeral },
      ],
    },
  ],
};

describe('ADR-0052: Anthropic cache_control survives the hop onto Responses', () => {
  test('a content-part breakpoint keeps its part position', () => {
    const payload = canonicalToResponsesPayload(anthropicRequestToIR(transcript), model);
    const message = (payload.input as any[])[0];
    expect(message.content[0]).toMatchObject({
      type: 'input_text',
      text: 'hi',
      prompt_cache_breakpoint: { mode: 'explicit' },
    });
  });

  test('a tool_use breakpoint rides the function_call item that ENDS at that boundary', () => {
    const payload = canonicalToResponsesPayload(anthropicRequestToIR(transcript), model);
    const items = payload.input as any[];
    const callIndex = items.findIndex((item) => item.type === 'function_call');
    // The marker must be at the END of the tool call, never moved back onto the assistant
    // text part: a shorter cached prefix is a different (cheaper-looking, worse) purchase.
    expect(items[callIndex].prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
    expect(items[callIndex - 1]).not.toHaveProperty('prompt_cache_breakpoint');
    expect(breakpointPositions(payload.input)).toEqual([
      'item[0]:message.part[0]',
      `item[${callIndex}]:function_call`,
      `item[${callIndex + 1}]:function_call_output`,
    ]);
  });

  test('a tool_result breakpoint rides its function_call_output item', () => {
    const payload = canonicalToResponsesPayload(anthropicRequestToIR(transcript), model);
    const output = (payload.input as any[]).find((item) => item.type === 'function_call_output');
    expect(output.prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
    // The output keeps the string shape it had before, so no vendor sees a new body shape.
    expect(typeof output.output).toBe('string');
  });

  test('the system marker folds with the text it marks instead of moving to an input item', () => {
    const request = anthropicRequestToIR({
      model: 'auto',
      max_tokens: 64,
      system: [{ type: 'text', text: 'sys', cache_control: ephemeral }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    const payload = canonicalToResponsesPayload(request, model);
    expect(payload.instructions).toBe('sys');
    expect(breakpointPositions(payload.input)).toEqual([]);
  });

  test('an opaque Responses breakpoint passes through untouched', () => {
    const request: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'hi', cache: { raw: { mode: 'explicit', ttl: '1h' } } }],
        },
      ],
    };
    const payload = canonicalToResponsesPayload(request, model);
    expect((payload.input as any[])[0].content[0].prompt_cache_breakpoint).toEqual({ mode: 'explicit', ttl: '1h' });
  });

  test('a per-breakpoint TTL is refused, never dropped', () => {
    const request: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi', cache: { type: 'ephemeral', ttl: '1h' } }] }],
    };
    const error = (() => {
      try {
        canonicalToResponsesPayload(request, model);
        return undefined;
      } catch (thrown) {
        return thrown as IrUnsupportedError;
      }
    })();
    expect(error).toBeInstanceOf(IrUnsupportedError);
    expect(error?.code).toBe('cache_ttl');
  });

  test('an unknown breakpoint kind is refused with a hint that names the accepted one', () => {
    const request: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hi', cache: { type: 'persistent' } }] }],
    };
    expect(() => canonicalToResponsesPayload(request, model)).toThrow(IrUnsupportedError);
    try {
      canonicalToResponsesPayload(request, model);
    } catch (thrown) {
      expect((thrown as IrUnsupportedError).message).toMatch(/ephemeral cache_control marker/);
    }
  });
});

describe('ADR-0052: the Responses reader recognizes the slot the writer stamps', () => {
  test('a full transcript survives IR → Responses → IR → Responses byte-identically', () => {
    const first = canonicalToResponsesPayload(anthropicRequestToIR(transcript), model);
    const second = canonicalToResponsesPayload(responsesRequestToIR(first), model);
    expect(second).toEqual(first);
  });

  test('an item-level breakpoint is read back into the canonical item, not dropped', () => {
    const ir = responsesRequestToIR({
      model: 'auto',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'Read',
          arguments: '{}',
          prompt_cache_breakpoint: { mode: 'explicit' },
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: 'body',
          prompt_cache_breakpoint: { mode: 'explicit' },
        },
      ],
    });
    expect(ir.input[1]).toMatchObject({ type: 'tool_call', cache: { raw: { mode: 'explicit' } } });
    expect(ir.input[2]).toMatchObject({ type: 'tool_result', cache: { raw: { mode: 'explicit' } } });
  });

  test('a breakpoint on an item kind with no canonical slot keeps the item verbatim', () => {
    const ir = responsesRequestToIR({
      model: 'auto',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
        {
          type: 'item_reference',
          id: 'msg_1',
          prompt_cache_breakpoint: { mode: 'explicit' },
        },
      ],
    });
    // Refusing is the gate's job on the next hop; the READER must not lose the marker, so an
    // item it cannot type faithfully is preserved whole instead of being narrowed silently.
    expect(ir.input[1]).toMatchObject({ type: 'extension', protocol: 'openai-responses' });
    expect((ir.input[1] as any).payload.prompt_cache_breakpoint).toEqual({ mode: 'explicit' });
  });
});

test('validates TTL on every system block', () => {
  const ir = anthropicRequestToIR({ ...transcript, system: [
    { type: 'text', text: 'A', cache_control: ephemeral },
    { type: 'text', text: 'B', cache_control: { ...ephemeral, ttl: '1h' } },
  ] });
  expect(() => canonicalToResponsesPayload(ir, model)).toThrow(/TTL/i);
});

test('counts each absorbed system marker exactly once', () => {
  const system = ['A', 'B'].map(text => ({ type: 'text', text, cache_control: ephemeral }));
  const ir = anthropicRequestToIR({ model: 'm', system, messages: [{ role: 'user', content: 'hi' }] });
  expect(planCacheMarkers(ir, 'openai-responses').absorbed).toBe(2);
});

test('retains a breakpoint inside text-only tool output', () => {
  const ir = anthropicRequestToIR({ model: 'm', messages: [{ role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'call_x', content: [
      { type: 'text', text: 'abc', cache_control: ephemeral }, { type: 'text', text: 'def' },
    ] },
  ] }] });
  const wire = canonicalToResponsesPayload(ir, model);
  expect(wire.input[0].output).toEqual([
    { type: 'input_text', text: 'abc', prompt_cache_breakpoint: { mode: 'explicit' } },
    { type: 'input_text', text: 'def' },
  ]);
});
