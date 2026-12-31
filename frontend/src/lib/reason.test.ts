import { describe, expect, it } from 'vitest';
import { formatReason, type Translate } from './reason';
import { enUS } from '../i18n/locales/en-US';
import { zhCN } from '../i18n/locales/zh-CN';

function makeTranslator(dict: Record<string, unknown>): Translate {
  return (path, params) => {
    const parts = path.split('.');
    let cur: unknown = dict;
    for (const part of parts) {
      if (!cur || typeof cur !== 'object' || !(part in cur)) return path;
      cur = (cur as Record<string, unknown>)[part];
    }
    if (typeof cur !== 'string') return path;
    return cur.replace(/\{(\w+)\}/g, (_m, k: string) =>
      params && k in params ? String(params[k]) : `{${k}}`,
    );
  };
}

describe('formatReason', () => {
  it('formats session.ratchet_reset in English and Chinese', () => {
    const tEn = makeTranslator(enUS as unknown as Record<string, unknown>);
    const tZh = makeTranslator(zhCN as unknown as Record<string, unknown>);

    expect(
      formatReason('session.ratchet_reset', { from: 'ultra', to: 'plus' }, 'fallback', tEn),
    ).toBe('Content prefix changed — ratchet reset: ultra → plus');

    expect(
      formatReason('session.ratchet_reset', { from: 'ultra', to: 'plus' }, 'fallback', tZh),
    ).toBe('会话内容前缀已变更，重置棘轮：ultra → plus');
  });

  it('keeps repinSuffix working beside session reason codes', () => {
    const tEn = makeTranslator(enUS as unknown as Record<string, unknown>);
    const out = formatReason(
      'session.ratchet_reset',
      { from: 'pro', to: 'plus', repin: 'health', repinFrom: 'p1/a', repinTo: 'p2/b' },
      'fallback',
      tEn,
    );
    expect(out).toContain('Content prefix changed — ratchet reset: pro → plus');
    expect(out).toContain('pin switched p1/a → p2/b (pinned model unavailable)');
  });

  it('formats capability repin cause with missing capability atoms', () => {
    const tEn = makeTranslator(enUS as unknown as Record<string, unknown>);
    const tZh = makeTranslator(zhCN as unknown as Record<string, unknown>);
    expect(
      formatReason(
        'session.preserved',
        { tier: 'plus', repin: 'capability', repinFrom: 'p1/text', repinTo: 'p2/vision', repinMissing: 'input:image' },
        'fallback',
        tEn,
      ),
    ).toContain('capability mismatch (input:image)');
    expect(
      formatReason(
        'session.preserved',
        { tier: 'plus', repin: 'capability', repinFrom: 'p1/text', repinTo: 'p2/vision', repinMissing: 'input:image' },
        'fallback',
        tZh,
      ),
    ).toContain('能力不匹配（input:image）');
  });

  it('defaults nested breaker.rate_limit status to 429 only when status is absent', () => {
    const tEn = makeTranslator(enUS as unknown as Record<string, unknown>);
    const fallback = formatReason(
      'breaker.consecutive',
      { count: 3, cause_code: 'breaker.rate_limit', message: 'too many' },
      'raw',
      tEn,
    );
    expect(fallback).toContain('429');
    expect(fallback).not.toContain('{status}');

    const explicit = formatReason(
      'breaker.consecutive',
      { count: 3, cause_code: 'breaker.rate_limit', status: 503, message: 'busy' },
      'raw',
      tEn,
    );
    expect(explicit).toContain('503');
    expect(explicit).not.toContain('{status}');
  });
});
