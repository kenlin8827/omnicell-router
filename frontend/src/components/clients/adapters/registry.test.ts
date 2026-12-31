import { describe, expect, it } from 'vitest';
import type { ClientStatus } from '../../../lib/api';
import { getClientUiAdapter, supportsExtraModels, virtualDefaultFor } from './index';

describe('client UI adapter registry', () => {
  it('declares client capabilities through adapter modules, not the page', () => {
    expect(supportsExtraModels('grok')).toBe(true);
    expect(supportsExtraModels('claude')).toBe(false);
    for (const id of ['kilo-code', 'mimocode', 'crush', 'goose', 'qwen-code', 'zed', 'factory', 'minimax-code', 'gemini-cli', 'antigravity']) {
      expect(supportsExtraModels(id)).toBe(true);
    }
    expect(getClientUiAdapter('gemini-cli')?.modelListHintKey).toBe('clients.geminiCliHint');
    expect(supportsExtraModels('free-code')).toBe(false);
    expect(virtualDefaultFor('grok')).toEqual([]);
    expect(virtualDefaultFor('opencode')).toEqual(['auto', 'lite', 'plus', 'pro', 'ultra']);
    expect(getClientUiAdapter('pi')?.roleTable).toBe(true);
    expect(getClientUiAdapter('omp')?.agentBindings).toBe(true);
    expect(getClientUiAdapter('hermes')?.SlotsSection).toBeTypeOf('function');
    expect(getClientUiAdapter('claude')?.contextWindow).toBe(true);
    expect(getClientUiAdapter('workbuddy')?.configNoteKey).toBe('clients.workbuddyHint');
  });

  it('browserkitten owns its reload notice and bounded roster watch', () => {
    const bk = getClientUiAdapter('browserkitten');
    expect(bk?.reasonText?.browserkitten_not_installed).toBe('clients.bkErrNotInstalled');
    const watchers: { match: (row: ClientStatus) => boolean; opts?: { intervalMs?: number; timeoutMs?: number } }[] = [];
    const result = bk?.afterAction?.({
      host: {
        openModal() {},
        closeModal() {},
        watchRoster(match, opts) {
          watchers.push({ match, opts });
        },
      },
      client: { name: 'browserkitten', hooked: false, extensionId: 'abcdefghijklmnopabcdefghijklmnop' } as ClientStatus,
      action: 'setup',
      result: {},
      drafts: {
        models: {},
        agentDrafts: {},
        linksOn: undefined,
        extras: [],
        virtuals: undefined,
        mode: 'default',
        contextWindow: undefined,
        apiKeyId: undefined,
      },
      t: (key) => key,
      lang: 'en',
    });
    expect(result).toEqual({
      notice: 'clients.bkReloadApplyNotice',
      ttlMs: 20000,
      copy: {
        label: 'clients.bkCopyExtensionsUrl',
        text: 'chrome://extensions/?id=abcdefghijklmnopabcdefghijklmnop',
      },
    });
    expect(watchers).toHaveLength(1);
    expect(watchers[0].opts).toEqual({ intervalMs: 2500, timeoutMs: 120_000 });
    expect(watchers[0].match({ name: 'browserkitten', hooked: true } as ClientStatus)).toBe(true);
    expect(watchers[0].match({ name: 'browserkitten', hooked: false } as ClientStatus)).toBe(false);
  });
});
