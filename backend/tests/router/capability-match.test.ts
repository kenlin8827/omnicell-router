import { describe, expect, it } from 'bun:test';
import type { ModelRegistration } from '../../src/config/types.js';
import type { CanonicalRequest } from '../../src/ir/types.js';
import {
  capabilitySkipCode,
  degradeUnsupportedMediaForModel,
  evaluateModelCapability,
  extractRequestCapabilities,
  filterCapableModels,
  isMediaOnlyMismatch,
  mergeCapabilities,
} from '../../src/router/capability-match.js';

const mkModel = (id: string, extra: Partial<ModelRegistration> = {}): ModelRegistration => ({
  id,
  provider: 'p',
  upstreamModel: id.split('/')[1] ?? id,
  tier: 'plus',
  pricing: { input: 1, output: 2, cacheRead: 0.1 },
  ...extra,
});

describe('extractRequestCapabilities & mergeCapabilities', () => {
  it('classifies plain text requests with zero hard requirements', () => {
    const req: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    };
    const caps = extractRequestCapabilities(req);
    expect(caps.hasHardRequirements).toBe(false);
    expect(caps.all).toEqual([]);
    expect(caps.fingerprint).toBe('');
  });

  it('extracts image, audio, video, pdf, output modalities, tools, and structured output', () => {
    const req: CanonicalRequest = {
      model: 'auto',
      stream: false,
      outputModalities: ['text', 'audio'],
      audioOutput: { voice: 'alloy', format: 'wav' },
      tools: [{ type: 'function', function: { name: 'search', parameters: { type: 'object' } } }],
      text: { format: { type: 'json_schema', name: 'out', schema: { type: 'object' } } },
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'image', source: { kind: 'url', url: 'https://example.test/old.png' } },
            { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } },
          ],
        },
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'video', source: { kind: 'url', url: 'https://example.test/v.mp4' } },
            { type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' }, filename: 'a.pdf' },
          ],
        },
      ],
    };
    const caps = extractRequestCapabilities(req);
    expect(caps.hasHardRequirements).toBe(true);
    expect(caps.inputModalities).toEqual(['image', 'audio', 'video', 'pdf']);
    expect(caps.currentTurnInputModalities).toEqual(['video', 'pdf']);
    expect(caps.historyOnlyInputModalities).toEqual(['image', 'audio']);
    expect(caps.outputModalities).toEqual(['audio']);
    expect(caps.needsTools).toBe(true);
    expect(caps.needsStructuredOutput).toBe(true);
    expect(caps.all).toEqual([
      'input:audio',
      'input:image',
      'input:pdf',
      'input:video',
      'output:audio',
      'structured_output',
      'tool_call',
    ]);
  });

  it('recurses into Anthropic file.source.kind="content" without adding pdf when only text/image nest inside', () => {
    const req: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [{
        type: 'message',
        role: 'user',
        content: [{
          type: 'file',
          filename: 'deck',
          source: {
            type: undefined as never,
            kind: 'content',
            parts: [
              { type: 'text', text: 'Slide 1' },
              { type: 'image', source: { kind: 'url', url: 'https://example.test/s1.png' } },
            ],
          } as any,
        }],
      }],
    };
    const caps = extractRequestCapabilities(req);
    expect(caps.inputModalities).toEqual(['image']);
    expect(caps.all).toEqual(['input:image']);
  });

  it('separates tool_result media into soft toolResultModalities (ADR-0054 §4)', () => {
    const req: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [
        { type: 'tool_call', id: 'c1', name: 'snap', arguments: '{}' },
        {
          type: 'tool_result',
          callId: 'c1',
          content: [{ type: 'image', source: { kind: 'base64', mediaType: 'image/png', data: 'iVBORw==' } }],
        },
      ],
    };
    const caps = extractRequestCapabilities(req);
    expect(caps.inputModalities).toEqual([]);
    expect(caps.toolResultModalities).toEqual(['image']);
    expect(caps.needsTools).toBe(true);
    expect(caps.all).toEqual(['tool_call']);
  });

  it('mergeCapabilities keeps latched atoms in historyOnlyInputModalities', () => {
    const base = extractRequestCapabilities({
      model: 'auto',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'text', text: 'follow-up' }] }],
    });
    const merged = mergeCapabilities(base, ['input:image', 'output:audio']);
    expect(merged.currentTurnInputModalities).toEqual([]);
    expect(merged.historyOnlyInputModalities).toEqual(['image']);
    expect(merged.outputModalities).toEqual(['audio']);
    expect(merged.all).toEqual(['input:image', 'output:audio']);
  });
});

describe('evaluateModelCapability & filterCapableModels', () => {
  it('does not apply chat-only disable flags to other declared wires', () => {
    const model = mkModel('p/multi', {
      protocols: ['openai-chat', 'google-gemini'],
      modalities: { input: ['text', 'audio', 'pdf'], output: ['text', 'audio'] },
      compatibility: { chatAudioInput: false, chatFileInput: false, chatAudioOutput: false },
    });
    const caps = extractRequestCapabilities({
      model: 'auto', stream: false, outputModalities: ['audio'],
      input: [{ type: 'message', role: 'user', content: [
        { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } },
        { type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } },
      ] }],
    });
    expect(evaluateModelCapability(model, caps).status).toBe('supported');
  });

  it('refuses media degradation when a containing document has a cache boundary', () => {
    const request: CanonicalRequest = {
      model: 'auto', stream: false,
      input: [{ type: 'message', role: 'user', content: [{
        type: 'file', cache: { type: 'ephemeral' },
        source: { kind: 'content', parts: [
          { type: 'text', text: 'before' },
          { type: 'image', source: { kind: 'url', url: 'https://example.test/i.png' } },
          { type: 'text', text: 'after' },
        ] },
      }] }],
    };
    const model = mkModel('p/text', { modalities: { input: ['text'], output: ['text'] } });
    expect(degradeUnsupportedMediaForModel(request, model, 'openai-chat', 'placeholder').canServe).toBe(false);
  });
  it('never replaces a citation-enabled document with a placeholder', () => {
    const model = mkModel('p/text', { modalities: { input: ['text'], output: ['text'] } });
    for (const source of [
      { kind: 'url', url: 'https://example.test/a.pdf' },
      { kind: 'content', parts: [{ type: 'image', source: { kind: 'url', url: 'https://example.test/i.png' } }] },
    ] as const) {
      const request: CanonicalRequest = {
        model: 'auto', stream: false,
        input: [{ type: 'message', role: 'user', content: [{
          type: 'file', source: source.kind === 'content' ? { kind: 'content', parts: [...source.parts] } : source,
          vendor: { 'anthropic-messages': { citations: { enabled: true } } },
        }] }],
      };
      expect(degradeUnsupportedMediaForModel(request, model, 'openai-chat', 'placeholder').canServe).toBe(false);
    }
  });
  it('evaluates tri-state verdicts across all axes including compatibility overrides and plugin wires', () => {
    const pluginTextOnly = mkModel('qoder/text', {
      wire: 'qoder',
      modalities: { input: ['text'], output: ['text'] },
      toolCall: false,
      structuredOutput: false,
    });
    const unknownModel = mkModel('custom/unknown', { wire: 'qoder' });
    const fullCapable = mkModel('p/omni', {
      modalities: { input: ['text', 'image', 'video'], output: ['text', 'image'] },
      compatibility: { chatFileInput: true, chatAudioInput: true, chatAudioOutput: true },
      toolCall: true,
      structuredOutput: true,
    });

    const caps = extractRequestCapabilities({
      model: 'auto',
      stream: false,
      outputModalities: ['image', 'audio'],
      tools: [{ type: 'function', function: { name: 'f', parameters: {} } }],
      text: { format: { type: 'json_object' } },
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'image', source: { kind: 'url', url: 'https://example.test/i.png' } },
          { type: 'audio', source: { kind: 'base64', mediaType: 'audio/wav', data: 'UklGRg==' } },
          { type: 'video', source: { kind: 'url', url: 'https://example.test/v.mp4' } },
          { type: 'file', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } },
        ],
      }],
    });

    expect(evaluateModelCapability(fullCapable, caps)).toEqual({ status: 'supported', missing: [], unknown: [] });
    const unknownVerdict = evaluateModelCapability(unknownModel, caps);
    expect(unknownVerdict.status).toBe('unknown');
    expect(unknownVerdict.missing).toEqual([]);
    const badVerdict = evaluateModelCapability(pluginTextOnly, caps);
    expect(badVerdict.status).toBe('unsupported');
    expect(badVerdict.missing.length).toBe(8);
  });

  it('orders confirmed before unknown and excludes unsupported while keeping bucket order', () => {
    const unsupported = mkModel('p/text', { modalities: { input: ['text'] } });
    const unknownA = mkModel('p/unknown-a');
    const visionA = mkModel('p/vision-a', { modalities: { input: ['text', 'image'] } });
    const unknownB = mkModel('p/unknown-b');
    const visionB = mkModel('p/vision-b', { modalities: { input: ['text', 'image'] } });

    const reqCaps = extractRequestCapabilities({
      model: 'auto',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'image', source: { kind: 'url', url: 'https://e/a.png' } }] }],
    });
    const res = filterCapableModels([unsupported, unknownA, visionA, unknownB, visionB], reqCaps);
    expect(res.confirmed.map((m) => m.id)).toEqual(['p/vision-a', 'p/vision-b']);
    expect(res.unknown.map((m) => m.id)).toEqual(['p/unknown-a', 'p/unknown-b']);
    expect(res.eligible.map((m) => m.id)).toEqual(['p/vision-a', 'p/vision-b', 'p/unknown-a', 'p/unknown-b']);
    expect(res.primaryPool.map((m) => m.id)).toEqual(['p/vision-a', 'p/vision-b']);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]!.model.id).toBe('p/text');
    expect(capabilitySkipCode(res.skipped[0]!.missing)).toBe('model_capability_image');
    expect(isMediaOnlyMismatch(res.skipped[0]!.missing)).toBe(true);
    expect(isMediaOnlyMismatch(['input:image', 'tool_call'])).toBe(false);
  });

  it('prefers image-capable models softly for tool_result media without excluding text-only models', () => {
    const textOnly = mkModel('p/text', { modalities: { input: ['text'] } });
    const vision = mkModel('p/vision', { modalities: { input: ['text', 'image'] } });
    const caps = extractRequestCapabilities({
      model: 'auto',
      stream: false,
      input: [{
        type: 'tool_result',
        callId: 'c1',
        content: [{ type: 'image', source: { kind: 'url', url: 'https://e/shot.png' } }],
      }],
    });
    const res = filterCapableModels([textOnly, vision], caps);
    expect(res.eligible.map((m) => m.id)).toEqual(['p/vision', 'p/text']);
    expect(res.skipped).toEqual([]);
  });
});

describe('degradeUnsupportedMediaForModel', () => {
  const textModel = mkModel('p/text', { modalities: { input: ['text'], output: ['text'] } });

  it('degrades unsupported media on a clone, preserving cache breakpoints and nested content-doc text', () => {
    const req: CanonicalRequest = {
      model: 'auto',
      stream: false,
      outputModalities: ['text', 'audio'],
      audioOutput: { voice: 'alloy', format: 'mp3' },
      input: [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'image', source: { kind: 'url', url: 'https://e/a.png' }, cache: { type: 'ephemeral' } },
          {
            type: 'file',
            filename: 'deck',
            context: 'Q4 notes',
            source: {
              kind: 'content',
              parts: [
                { type: 'text', text: 'Keep this text' },
                { type: 'image', source: { kind: 'url', url: 'https://e/s.png' } },
              ],
            },
          },
          { type: 'file', filename: 'spec.pdf', source: { kind: 'base64', mediaType: 'application/pdf', data: 'JVBERi0=' } },
        ],
      }],
    };
    const snapshot = JSON.stringify(req);
    const out = degradeUnsupportedMediaForModel(req, textModel, 'openai-chat', 'placeholder');
    expect(out.canServe).toBe(true);
    expect(out.degradedParts).toBe(5);
    expect(out.degradedKinds).toEqual(['input:image', 'input:pdf', 'output:audio']);
    expect(JSON.stringify(req)).toBe(snapshot);
    expect(out.request.outputModalities).toEqual(['text']);
    expect(out.request.audioOutput).toBeUndefined();

    const msg = out.request.input[0]!;
    expect(msg.type).toBe('message');
    if (msg.type === 'message') {
      expect(msg.content[0]).toEqual({
        type: 'text',
        text: "[image omitted: model 'p/text' does not support image input; do not fabricate its contents]",
        cache: { type: 'ephemeral' },
      });
      expect(msg.content[1]).toEqual({ type: 'text', text: '[Document context (deck)]: Q4 notes' });
      expect(msg.content[2]).toEqual({ type: 'text', text: 'Keep this text' });
      expect(msg.content[3]).toEqual({
        type: 'text',
        text: "[image omitted: model 'p/text' does not support image input; do not fabricate its contents]",
      });
      expect(msg.content[4]).toEqual({
        type: 'text',
        text: "[file (spec.pdf) omitted: model 'p/text' does not support file input; do not fabricate its contents]",
      });
    }
  });

  it('history_only rescues prior-turn media and refuses current-turn media', () => {
    const priorOnly: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [
        { type: 'message', role: 'user', content: [{ type: 'image', source: { kind: 'url', url: 'https://e/old.png' } }] },
        { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'seen' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'summarize' }] },
      ],
    };
    const rescued = degradeUnsupportedMediaForModel(priorOnly, textModel, 'openai-chat', 'history_only');
    expect(rescued.canServe).toBe(true);
    expect(rescued.degradedParts).toBe(1);

    const currentTurn: CanonicalRequest = {
      model: 'auto',
      stream: false,
      input: [{ type: 'message', role: 'user', content: [{ type: 'image', source: { kind: 'url', url: 'https://e/now.png' } }] }],
    };
    expect(degradeUnsupportedMediaForModel(currentTurn, textModel, 'openai-chat', 'history_only').canServe).toBe(false);
    expect(degradeUnsupportedMediaForModel(priorOnly, textModel, 'openai-chat', 'refuse').canServe).toBe(false);
  });
});
