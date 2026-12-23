/**
 * The modelMappings CONTRACT every client-gateway plugin shares. Any behavior
 * pinned here holds across antigravity, cursor, qoder, opencode and jetbrains
 * at once — the blast radius the shared module was extracted to make visible.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mappingCaption,
  mappingFor,
  parseModelMapping,
  parseModelMappings,
  stripOcrPrefix,
} from '../../src/plugins/model-mappings.js';

describe('modelMappings — row grammar', () => {
  it('parses target, trailing effort pin, label and ocr/ stripping', () => {
    assert.deepEqual(parseModelMapping('gemini-3.8-flash=ocr/kimi/k3@HIGH#Kimi K3'), {
      clientId: 'gemini-3.8-flash',
      target: 'kimi/k3',
      label: 'Kimi K3',
      effort: 'high',
    });
    assert.deepEqual(parseModelMapping('x=acme/model@beta'), {
      clientId: 'x',
      target: 'acme/model@beta',
      label: '',
    });
    assert.equal(stripOcrPrefix('ocr/k3'), 'k3');
    assert.equal(stripOcrPrefix('k3'), 'k3');
  });

  it('skips disabled rows, keeps the first enabled row per id, and accepts newline text', () => {
    assert.equal(parseModelMapping('!x=y'), undefined);
    assert.deepEqual(
      parseModelMappings('!a=off\nb=first\nb=second\nc=ocr/third').map((m) => [m.clientId, m.target]),
      [
        ['b', 'first'],
        ['c', 'third'],
      ],
    );
  });
});

describe('modelMappings — glob resolution', () => {
  it('compiles `*` rows to an anchored literal glob and leaves exact rows plain', () => {
    const pattern = parseModelMapping('gemini-3.8-*=lite')!;
    assert.ok(pattern.re instanceof RegExp);
    assert.equal('re' in parseModelMapping('gemini-4-neon=pro')!, false);
    const mappings = parseModelMappings(['gemini-3.8-*=lite']);
    assert.equal(mappingFor(mappings, 'gemini-3.8-flash')?.target, 'lite');
    assert.equal(mappingFor(mappings, 'gemini-3x8-flash'), undefined);
    assert.equal(mappingFor(mappings, 'xgemini-3.8-flash'), undefined);
    assert.equal(mappingFor(parseModelMappings(['*=all']), 'anything')?.target, 'all');
  });

  it('resolves exact first, then longest literal, then config order', () => {
    const mappings = parseModelMappings([
      'gemini-4-*=lite',
      'gemini-4-*-high=deepseek/flash',
      'gemini-4-neon-high=kimi/k3@low',
    ]);
    assert.deepEqual(mappingFor(mappings, 'gemini-4-neon-high'), {
      clientId: 'gemini-4-neon-high',
      target: 'kimi/k3',
      label: '',
      effort: 'low',
    });
    assert.equal(mappingFor(mappings, 'gemini-4-carbon-high')?.target, 'deepseek/flash');
    assert.equal(mappingFor(mappings, 'gemini-4-carbon-low')?.target, 'lite');
    const tie = (specs: string[]) => mappingFor(parseModelMappings(specs), 'gemini-4-carbon-high')?.target;
    assert.equal(tie(['gemini-*-*=first', '*-carbon-*=second']), 'first');
    assert.equal(tie(['*-carbon-*=second', 'gemini-*-*=first']), 'second');
  });

  it('builds the shared caption from label, optional original name, or target + effort', () => {
    assert.equal(
      mappingCaption(parseModelMapping('a=b@high#Custom')!, 'Gemini Neon High'),
      'Custom',
    );
    assert.equal(mappingCaption(parseModelMapping('a=b@high')!), 'OCR · b · high');
    assert.equal(mappingCaption(parseModelMapping('a=b')!), 'OCR · b');
    assert.equal(
      mappingCaption(parseModelMapping('a=b@high')!, 'Gemini Neon High'),
      'Gemini Neon High · OCR · b · high',
    );
    assert.equal(mappingCaption(parseModelMapping('a=b')!, 'GPT-5'), 'GPT-5 · OCR · b');
    assert.equal(mappingCaption(parseModelMapping('a=b')!, '  '), 'OCR · b');
  });
});
