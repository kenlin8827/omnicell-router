import { describe, expect, it } from 'vitest';
import { buildAutoComboCandidates, finalizeAutoGroups, type AutoComboSource } from './combo-auto';

const connected = new Set(['opencode-go', 'qoder', 'workbuddy']);
const reserved = new Set(['auto', 'lite', 'plus', 'pro', 'ultra']);
const taken = new Set<string>();

const model = (over: Partial<AutoComboSource> & Pick<AutoComboSource, 'id'>): AutoComboSource => ({
  kind: 'model',
  owned_by: over.id.split('/')[0],
  ...over,
});

describe('buildAutoComboCandidates', () => {
  it('merges exact id aliases across providers under the catalog family name', () => {
    const models = [
      model({
        id: 'opencode-go/foo-mini',
        name: 'Foo Mini',
        comboHint: { id: 'foo-mini', family: 'foo-mini', label: 'Foo Mini Catalog', match: 'id' },
      }),
      model({
        id: 'qoder/foo-mini',
        name: 'Qoder Foo Mini',
        comboHint: { id: 'foo-mini', family: 'foo-mini', label: 'Foo Mini Catalog', match: 'id' },
      }),
    ];
    const [group, ...rest] = buildAutoComboCandidates(models, connected, new Map(), reserved, taken);
    expect(rest).toEqual([]);
    expect(group).toMatchObject({ id: 'foo-mini', label: 'Foo Mini' });
    expect(group.members.map((m) => m.id)).toEqual(['opencode-go/foo-mini', 'qoder/foo-mini']);
  });

  it('merges canonical-family models even when their display names differ', () => {
    const family = 'deepseek/deepseek-v4-flash';
    const models = [
      model({
        id: 'opencode-go/deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash 1017',
        comboHint: { id: 'deepseek-v4.1-flash', family, label: 'DeepSeek V4.1 Flash 1017', match: 'id' },
      }),
      model({
        id: 'qoder/deepseek-v4-flash',
        name: 'DeepSeek V4 Flash',
        comboHint: { id: 'deepseek-v4.1-flash', family, label: 'DeepSeek V4.1 Flash 1017', match: 'canonical' },
      }),
    ];
    const [group, ...rest] = buildAutoComboCandidates(models, connected, new Map(), reserved, taken);
    expect(rest).toEqual([]);
    expect(group.members).toHaveLength(2);
    expect(group.label).toBe('DeepSeek V4.1 Flash');
    expect(group.id).toBe('deepseek-v4.1-flash');
  });

  it('merges two catalog families that derive the same combo id instead of suffixing -2', () => {
    const models = [
      model({
        id: 'workbuddy/a',
        name: 'DeepSeek V4.1 Flash',
        comboHint: { id: 'a', family: 'family/a', label: 'DeepSeek V4.1 Flash', match: 'canonical' },
      }),
      model({
        id: 'qoder/b',
        name: 'DeepSeek V4.1 Flash',
        comboHint: { id: 'b', family: 'family/b', label: 'DeepSeek V4.1 Flash', match: 'canonical' },
      }),
    ];
    const [group, ...rest] = buildAutoComboCandidates(models, connected, new Map(), reserved, taken);
    expect(rest).toEqual([]);
    expect(group.id).toBe('deepseek-v4.1-flash');
    expect(group.members.map((m) => m.id)).toEqual(['qoder/b', 'workbuddy/a']);
  });

  it('does not borrow a catalog label into a name/id fallback group', () => {
    const models = [
      model({
        id: 'opencode-go/foo',
        name: 'Foo',
        comboHint: { id: 'foo', family: 'family/foo', label: 'Foo Catalog', match: 'canonical' },
      }),
      model({ id: 'qoder/foo', name: 'Foo' }),
    ];
    const groups = buildAutoComboCandidates(models, connected, new Map(), reserved, taken);
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.label).sort()).toEqual(['Foo', 'Foo Catalog']);
    expect(groups.every((g) => g.members.length === 1)).toBe(true);
  });

  it('reuses an existing combo id and keeps its operator settings', () => {
    const models = [
      model({ id: 'opencode-go/deepseek', name: 'DeepSeek' }),
      model({ id: 'qoder/deepseek', name: 'DeepSeek' }),
    ];
    const existing = new Map([['deepseek', 'DeepSeek']]);
    const [group] = buildAutoComboCandidates(models, connected, existing, reserved, taken);
    expect(group).toMatchObject({ id: 'DeepSeek', updatesExisting: true });
    expect(group.members).toHaveLength(2);
  });

  it('reuses a reserved spelling as <id>-model and blocks a registered model id', () => {
    const models = [model({ id: 'p/auto', name: 'Auto' }), model({ id: 'p/gpt-5', name: 'gpt-5' })];
    const groups = buildAutoComboCandidates(models, connected, new Map(), reserved, new Set(['gpt-5']));
    expect(groups.find((g) => g.label === 'Auto')).toMatchObject({ id: 'auto-model' });
    expect(groups.find((g) => g.label === 'gpt-5')).toMatchObject({
      id: 'gpt-5',
      conflict: 'combos.warnShadowModel',
    });
  });

  it('keeps registered-id order independent of connectivity', () => {
    const models = [
      model({ id: 'opencode-go/foo', name: 'Foo' }),
      model({ id: 'qoder/foo', name: 'Foo' }),
    ];
    const expected = ['opencode-go/foo', 'qoder/foo'];
    for (const providers of [connected, new Set<string>(), new Set(['qoder'])]) {
      const [group] = buildAutoComboCandidates(models, providers, new Map(), reserved, taken);
      expect(group.members.map((m) => m.id)).toEqual(expected);
    }
  });

  it('sorts AI-regroup members by id in finalizeAutoGroups', () => {
    const [group] = finalizeAutoGroups(
      [{
        label: 'Foo',
        named: true,
        members: [
          { id: 'qoder/foo', connected: true },
          { id: 'opencode-go/foo', connected: false },
        ],
      }],
      new Map(),
      reserved,
      taken,
    );
    expect(group.members.map((m) => m.id)).toEqual(['opencode-go/foo', 'qoder/foo']);
  });

  it('orders members by declared provider priority, then id', () => {
    const models = [
      model({ id: 'deepseek/foo', name: 'Foo' }),
      model({ id: 'qoder/foo', name: 'Foo' }),
      model({ id: 'zzz/foo', name: 'Foo', owned_by: 'workbuddy' }),
      model({ id: 'opencode-go/foo', name: 'Foo' }),
    ];
    const [group] = buildAutoComboCandidates(
      models,
      connected,
      new Map(),
      reserved,
      taken,
      ['workbuddy', 'opencode-go', 'deepseek'],
    );
    expect(group.members.map((m) => m.id)).toEqual([
      'zzz/foo',
      'opencode-go/foo',
      'deepseek/foo',
      'qoder/foo',
    ]);
  });

  it('applies provider priority to AI-regroup finalizeAutoGroups', () => {
    const [group] = finalizeAutoGroups(
      [{
        label: 'Foo',
        named: true,
        members: [
          { id: 'opencode-go/foo', connected: true },
          { id: 'deepseek/foo', connected: true, provider: 'deepseek' },
          { id: 'workbuddy/foo', connected: false, provider: 'workbuddy' },
        ],
      }],
      new Map(),
      reserved,
      taken,
      ['workbuddy', 'deepseek'],
    );
    expect(group.members.map((m) => m.id)).toEqual([
      'workbuddy/foo',
      'deepseek/foo',
      'opencode-go/foo',
    ]);
  });
});
