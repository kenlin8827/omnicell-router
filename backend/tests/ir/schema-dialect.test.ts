import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import { canonicalJsonSchema, wireSchemaFor } from '../../src/ir/schema-dialect.js';
import { chatRequestToIR, irToChatRequest } from '../../src/ir/adapters/openai-chat.js';
import { responsesRequestToIR, canonicalToResponsesPayload } from '../../src/ir/adapters/openai-responses.js';
import { anthropicRequestToIR, canonicalToAnthropicPayload } from '../../src/ir/adapters/anthropic-messages.js';
import { canonicalToGooglePayload } from '../../src/ir/adapters/google-gemini.js';
import { googleRequestToIR } from '../../src/ir/adapters/google-gemini-compat.js';

const model: ModelRegistration = {
  id: 'provider/model', provider: 'provider', upstreamModel: 'upstream-model', tier: 'plus',
  pricing: { input: 1, output: 1, cacheRead: 0.1 },
};

const geminiParameters = {
  type: 'OBJECT',
  properties: {
    path: { type: 'STRING', minLength: '1' },
    lines: { type: 'ARRAY', items: { type: 'INTEGER' }, maxItems: '12', minimum: '1' },
    note: { type: 'STRING', nullable: true },
    kind: { type: 'STRING', enum: ['FILE', 'DIR'] },
    type: { type: 'STRING', default: 'OBJECT' },
  },
  required: ['path'],
};

const canonicalParameters = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    lines: { type: 'array', items: { type: 'integer' }, maxItems: 12, minimum: 1 },
    note: { type: ['string', 'null'] },
    kind: { type: 'string', enum: ['FILE', 'DIR'] },
    type: { type: 'string', default: 'OBJECT' },
  },
  required: ['path'],
};

const geminiResponseSchema = { type: 'OBJECT', properties: { ok: { type: 'BOOLEAN' } } };
const canonicalResponseSchema = { type: 'object', properties: { ok: { type: 'boolean' } } };

const inboundParsers: Record<string, () => CanonicalRequest> = {
  chat: () => chatRequestToIR({
    model: 'auto',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: geminiParameters } }],
    response_format: { type: 'json_schema', json_schema: { name: 'out', schema: geminiResponseSchema } },
  } as any),
  responses: () => responsesRequestToIR({
    model: 'auto',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    tools: [{ type: 'function', name: 'read_file', parameters: geminiParameters }],
    text: { format: { type: 'json_schema', name: 'out', schema: geminiResponseSchema } },
  }),
  anthropic: () => anthropicRequestToIR({
    model: 'auto',
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'read_file', input_schema: geminiParameters }],
    output_config: { format: { type: 'json_schema', name: 'out', schema: geminiResponseSchema } },
  }),
  gemini: () => googleRequestToIR({
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: geminiParameters }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: geminiResponseSchema },
  }),
};

const geminiProjectedParameters = {
  type: 'object',
  properties: {
    path: { type: 'string', minLength: 1 },
    lines: { type: 'array', items: { type: 'integer' }, maxItems: 12, minimum: 1 },
    note: { type: 'string', nullable: true },
    kind: { type: 'string', enum: ['FILE', 'DIR'] },
    type: { type: 'string' },
  },
  required: ['path'],
};

describe('schema dialect across the protocol matrix', () => {
  it('canonicalizes wire dialect schema to JSON Schema on every ingress surface', () => {
    for (const [surface, parse] of Object.entries(inboundParsers)) {
      const request = parse();
      assert.deepEqual(request.tools?.[0]?.function.parameters, canonicalParameters, `${surface} tool parameters`);
      assert.deepEqual(
        request.text?.format?.type === 'json_schema' ? request.text.format.schema : undefined,
        canonicalResponseSchema,
        `${surface} response schema`,
      );
    }
  });

  it('projects the canonical schema into each egress dialect across the matrix', () => {
    for (const [surface, parse] of Object.entries(inboundParsers)) {
      const request = parse();
      const chat = irToChatRequest(request, model.upstreamModel!) as any;
      assert.deepEqual(chat.tools[0].function.parameters, canonicalParameters, `${surface} -> chat tool`);
      assert.deepEqual(chat.response_format.json_schema.schema, canonicalResponseSchema, `${surface} -> chat format`);

      const responses = canonicalToResponsesPayload(request, model) as any;
      assert.deepEqual(responses.tools[0].parameters, canonicalParameters, `${surface} -> responses tool`);
      assert.deepEqual(responses.text.format.schema, canonicalResponseSchema, `${surface} -> responses format`);

      const anthropic = canonicalToAnthropicPayload(request, model) as any;
      assert.deepEqual(anthropic.tools[0].input_schema, canonicalParameters, `${surface} -> anthropic tool`);
      assert.deepEqual(anthropic.output_config.format.schema, canonicalResponseSchema, `${surface} -> anthropic format`);

      const google = canonicalToGooglePayload(request, model) as any;
      assert.deepEqual(
        google.tools[0].functionDeclarations[0].parameters,
        geminiProjectedParameters,
        `${surface} -> gemini tool`,
      );
      assert.deepEqual(
        google.generationConfig.responseSchema,
        canonicalResponseSchema,
        `${surface} -> gemini format`,
      );
    }
  });

  it('is idempotent on canonical JSON Schema and keeps literals byte-identical', () => {
    const once = canonicalJsonSchema(geminiParameters);
    assert.deepEqual(canonicalJsonSchema(once), canonicalParameters);
    assert.deepEqual(once, canonicalParameters);
  });

  it('wireSchemaFor canonicalizes JSON Schema targets and keeps the Gemini projection separate', () => {
    for (const protocol of ['openai-chat', 'openai-responses', 'anthropic-messages']) {
      assert.deepEqual(wireSchemaFor(geminiParameters, protocol), canonicalParameters, protocol);
    }
    assert.deepEqual(wireSchemaFor(canonicalParameters, 'google-gemini'), geminiProjectedParameters);
  });

  it('projects canonical JSON Schema null unions, $refs, const and additionalProperties into Gemini', () => {
    const schema = {
      $defs: { Label: { type: 'string' } },
      type: 'object',
      title: 'Args',
      additionalProperties: false,
      properties: {
        label: { $ref: '#/$defs/Label' },
        level: { const: 'high' },
        maybe: { type: ['integer', 'null'], default: 3 },
      },
      required: ['label', 'ghost'],
    };
    assert.deepEqual(wireSchemaFor(schema, 'google-gemini'), {
      type: 'object',
      properties: {
        label: { type: 'string' },
        level: { enum: ['high'] },
        maybe: { type: 'integer', nullable: true },
      },
      required: ['label'],
    });
  });

  it('keeps null admission when nullable widens a value-restricted schema (enum / const)', () => {
    const canonical = canonicalJsonSchema({
      type: 'object',
      properties: {
        kind: { type: 'string', nullable: true, enum: ['a', 'b'] },
        tag: { nullable: true, enum: ['x'] },
        level: { type: 'string', nullable: true, const: 'high' },
      },
    });
    assert.deepEqual(canonical, {
      type: 'object',
      properties: {
        kind: { type: ['string', 'null'], enum: ['a', 'b', null] },
        tag: { enum: ['x', null] },
        level: { type: ['string', 'null'], enum: ['high', null] },
      },
    });
    // Gemini carries null admission on `nullable`, never as an enum member.
    assert.deepEqual(wireSchemaFor(canonical as Record<string, unknown>, 'google-gemini'), {
      type: 'object',
      properties: {
        kind: { type: 'string', nullable: true, enum: ['a', 'b'] },
        tag: { nullable: true, enum: ['x'] },
        level: { type: 'string', nullable: true, enum: ['high'] },
      },
    });
  });
});
