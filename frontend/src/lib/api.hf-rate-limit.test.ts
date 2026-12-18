import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, MarketRateLimitError } from './api';

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('HuggingFace market rate limit errors', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('surfaces a rate-limited search answer carried on HTTP 200', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      status: 'ok',
      models: [],
      endpoint: 'https://huggingface.co',
      message: 'rate limited',
      code: 'rate_limited',
      retryAfterMs: 7500,
    }, 200)));

    const err = await api.searchHfModels('qwen').catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(MarketRateLimitError);
    expect(err).toMatchObject({ code: 'rate_limited', retryAfterMs: 7500, message: 'rate limited' });
  });

  it('surfaces a rate-limited repo tree carried on HTTP 429', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      status: 'error',
      message: 'rate limited',
      code: 'rate_limited',
      retryAfterMs: 4200,
    }, 429)));

    const err = await api.getHfModelFiles('acme/repo').catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(MarketRateLimitError);
    expect(err).toMatchObject({ retryAfterMs: 4200 });
  });

  it('sends detail refreshes to the gateway with the browser cache disabled', async () => {
    const fetch = vi.fn(async () => jsonResponse({ status: 'ok', files: [] }, 200));
    vi.stubGlobal('fetch', fetch);

    await api.getHfModelFiles('acme/repo', { refresh: true });

    expect(fetch).toHaveBeenCalledWith(
      '/api/admin/local-models/hf/model?id=acme%2Frepo&refresh=1',
      expect.objectContaining({ cache: 'no-store' }),
    );
  });

  it('keeps a plain server failure as an ordinary error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      status: 'error',
      message: 'upstream failed',
    }, 502)));

    const err = await api.getHfModelFiles('acme/repo').catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(MarketRateLimitError);
    expect((err as Error).message).toBe('upstream failed');
  });
});
