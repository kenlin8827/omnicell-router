/**
 * `humanizeKey` — the label fallback for wire values that arrive as bare
 * identifiers.
 *
 * The motivating case is a plugin whose `configSchema` declares
 * `{key: 'previewBytes', type: 'number'}` with no localized `title`: the
 * settings drawer used to print the raw identifier as the field heading. The
 * contract that matters is (a) every casing convention spaces out, (b) the
 * result is stable and capitalized so it reads as a label, and (c) an input
 * with no word characters comes back untouched (never an empty heading).
 */
import { describe, expect, it } from 'vitest';
import { fmtDur, fmtGiB, humanizeKey } from './format';

const zhT = (key: string, params?: Record<string, string | number>): string => {
  const table: Record<string, string> = {
    'duration.seconds': '{n} 秒',
    'duration.minutes': '{n} 分钟',
    'duration.hours': '{n} 小时',
    'duration.days': '{n} 天',
  };
  return (table[key] ?? key).replace(/\{n\}/g, String(params?.n ?? ''));
};

describe('fmtDur', () => {
  it('maps the unit through the locale table at every threshold', () => {
    expect(fmtDur(0, zhT)).toBe('0 秒');
    expect(fmtDur(45_000, zhT)).toBe('45 秒');
    expect(fmtDur(180_000, zhT)).toBe('3 分钟');
    expect(fmtDur(5 * 3_600_000, zhT)).toBe('5 小时');
    expect(fmtDur(7 * 86_400_000, zhT)).toBe('7 天');
  });
});

describe('fmtGiB', () => {
  // The disk guard emits the same 1024^3 unit and label. Mislabelling this as
  // GB made a 128.7 GB (119.9 GiB) three-shard install read as "needs 130 GB"
  // beside a 119.9 row, which the operator reasonably took for a false alarm.
  it('labels binary units GiB, not GB', () => {
    expect(fmtGiB(128735204448)).toBe('119.9 GiB');
    expect(fmtGiB(1024 ** 3)).toBe('1.0 GiB');
  });
});

describe('humanizeKey', () => {
  it('spaces camelCase and capitalizes the head', () => {
    expect(humanizeKey('previewBytes')).toBe('Preview bytes');
    expect(humanizeKey('interceptDesktop')).toBe('Intercept desktop');
  });

  it('spaces snake_case and kebab-case', () => {
    expect(humanizeKey('max_result_chars')).toBe('Max result chars');
    expect(humanizeKey('tool-timeout-ms')).toBe('Tool timeout ms');
  });

  it('keeps acronym boundaries as separate words', () => {
    expect(humanizeKey('HTTPProxyHost')).toBe('Http proxy host');
    expect(humanizeKey('apiKeyID')).toBe('Api key id');
  });

  it('leaves a single word capitalized and a symbol-only key untouched', () => {
    expect(humanizeKey('model')).toBe('Model');
    expect(humanizeKey('__')).toBe('__');
  });
});
