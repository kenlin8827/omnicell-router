import { describe, expect, it } from 'vitest';
import { OcApiError } from './api';
import { apiErrorText } from './useModelTest';

const t = (key: string, params?: Record<string, string | number>): string => {
  if (key === 'op.probeUnreachable') return `无法访问 ${params?.url}：${params?.cause}`;
  if (key === 'op.pullHttp') return `${params?.url} → HTTP ${params?.status}`;
  if (key === 'op.pullNonJson') return `${params?.url} returned non-JSON content`;
  return key;
};

describe('apiErrorText model-pull failures', () => {
  it('composes pull_unreachable from the structured url and cause', () => {
    const err = new OcApiError('cannot reach', 'pull_unreachable', {
      url: 'https://copilot.tencent.com/v3/config',
      cause: 'ECONNREFUSED',
    });
    expect(apiErrorText(err, 'workbuddy-cn', t)).toBe('无法访问 https://copilot.tencent.com/v3/config：ECONNREFUSED');
  });

  it('falls back to the real server message when url/cause are absent', () => {
    const err = new OcApiError(
      'live catalog mount unreachable for https://copilot.tencent.com',
      'pull_unreachable',
      { success: false, error: 'live catalog mount unreachable for https://copilot.tencent.com' }
    );
    expect(apiErrorText(err, 'workbuddy-cn', t)).toBe('live catalog mount unreachable for https://copilot.tencent.com');
  });

  it('returns cause alone when only cause is present (no ? placeholder)', () => {
    const err = new OcApiError('HTTP 502', 'pull_unreachable', { cause: 'catalog refused: code=40101' });
    expect(apiErrorText(err, 'qoder', t)).toBe('catalog refused: code=40101');
  });

  it('keeps pull_http composition with status and upstream body', () => {
    const err = new OcApiError('HTTP', 'pull_http', {
      url: 'https://copilot.tencent.com/v3/config',
      httpStatus: 403,
      upstreamBody: 'forbidden',
    });
    expect(apiErrorText(err, 'workbuddy-cn', t)).toBe(
      'https://copilot.tencent.com/v3/config → HTTP 403 | forbidden'
    );
  });
});
