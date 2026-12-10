import { describe, expect, it } from 'bun:test';
import {
  MAX_REGROUP_GROUPS,
  MAX_REGROUP_MODELS,
  buildRegroupPrompt,
  parseRegroupResponse,
  sanitizeRegroupModels,
  type RegroupModel,
} from '../../src/combos/regroup.js';

/**
 * AI regrouping is a PREVIEW input. The parser is the only thing standing
 * between a plausible-looking answer and a combo that silently drops or
 * invents a member, so the total-partition contract is locked here.
 */

const models: RegroupModel[] = [
  { id: 'openai/gpt-5.5', name: 'GPT-5.5', provider: 'openai' },
  { id: 'azure/gpt-5.5', name: 'GPT-5.5', provider: 'azure' },
  { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', provider: 'deepseek' },
  { id: 'local/qwen3-32b', name: 'Qwen3 32B', provider: 'local' },
];

const ids = models.map((m) => m.id);

describe('sanitizeRegroupModels', () => {
  it('keeps id, name and provider and drops unrelated fields', () => {
    const result = sanitizeRegroupModels([
      { id: ' a/model ', name: ' A Model ', provider: ' a ', ignored: true },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.models).toEqual([{ id: 'a/model', name: 'A Model', provider: 'a' }]);
  });

  it('rejects a non-array, an empty catalog, duplicate ids and oversized catalogs', () => {
    expect(sanitizeRegroupModels(null).ok).toBe(false);
    expect(sanitizeRegroupModels([]).ok).toBe(false);
    expect(sanitizeRegroupModels([{ id: 'a' }, { id: ' a ' }]).ok).toBe(false);
    const many = Array.from({ length: MAX_REGROUP_MODELS + 1 }, (_, i) => ({ id: `p/m${i}` }));
    expect(sanitizeRegroupModels(many).ok).toBe(false);
  });
});

describe('buildRegroupPrompt', () => {
  it('includes every model id and the one-object JSON contract', () => {
    const { system, user } = buildRegroupPrompt(models);
    for (const id of ids) expect(user).toContain(id);
    expect(system).toContain('"groups"');
    expect(system).toContain('complete new partition');
    expect(system).not.toContain('```');
  });
});

describe('parseRegroupResponse', () => {
  it('accepts a fenced total partition, including singletons', () => {
    const text = [
      'Here is the grouping:',
      '```json',
      JSON.stringify({
        groups: [
          { label: 'GPT-5.5', members: ['openai/gpt-5.5', 'azure/gpt-5.5'] },
          { label: 'DeepSeek V4 Pro', members: ['deepseek/deepseek-v4-pro'] },
          { label: 'Qwen3 32B', members: ['local/qwen3-32b'] },
        ],
      }),
      '```',
    ].join('\n');
    const result = parseRegroupResponse(text, models);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.groups.map((g) => g.label)).toEqual(['GPT-5.5', 'DeepSeek V4 Pro', 'Qwen3 32B']);
    expect(result.groups[0].members).toEqual(['openai/gpt-5.5', 'azure/gpt-5.5']);
  });

  it('normalizes whitespace in labels and preserves group order', () => {
    const result = parseRegroupResponse(
      JSON.stringify({
        groups: [
          { label: '  GPT   5.5 ', members: ['openai/gpt-5.5', 'azure/gpt-5.5'] },
          { label: 'Other', members: ['deepseek/deepseek-v4-pro', 'local/qwen3-32b'] },
        ],
      }),
      models,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.groups[0].label).toBe('GPT 5.5');
  });

  it('refuses a missing model, an unknown id, and a duplicate member', () => {
    const base = {
      groups: [
        { label: 'A', members: ['openai/gpt-5.5'] },
        { label: 'B', members: ['azure/gpt-5.5', 'deepseek/deepseek-v4-pro', 'local/qwen3-32b'] },
      ],
    };
    expect(parseRegroupResponse(JSON.stringify(base), models).ok).toBe(true);

    const missing = structuredClone(base);
    missing.groups[1].members.pop();
    const missingResult = parseRegroupResponse(JSON.stringify(missing), models);
    expect(missingResult.ok).toBe(false);
    if (!missingResult.ok) expect(missingResult.reason).toContain('missing model ids');

    const unknown = structuredClone(base);
    unknown.groups[1].members.push('vendor/not-in-catalog');
    const unknownResult = parseRegroupResponse(JSON.stringify(unknown), models);
    expect(unknownResult.ok).toBe(false);
    if (!unknownResult.ok) expect(unknownResult.reason).toContain('unknown model ids');

    const duplicate = structuredClone(base);
    duplicate.groups[1].members.push('openai/gpt-5.5');
    const duplicateResult = parseRegroupResponse(JSON.stringify(duplicate), models);
    expect(duplicateResult.ok).toBe(false);
    if (!duplicateResult.ok) expect(duplicateResult.reason).toContain('duplicate model ids');
  });

  it('refuses an empty answer, empty groups, and too many groups', () => {
    expect(parseRegroupResponse('', models).ok).toBe(false);
    expect(parseRegroupResponse('{"groups":[]}', models).ok).toBe(false);
    expect(parseRegroupResponse('{"groups":[{"label":"A","members":[]}]}', models).ok).toBe(false);
    const tooMany = {
      groups: Array.from({ length: MAX_REGROUP_GROUPS + 1 }, (_, i) => ({
        label: `G${i}`,
        members: [ids[i % ids.length]],
      })),
    };
    expect(parseRegroupResponse(JSON.stringify(tooMany), models).ok).toBe(false);
  });
});
