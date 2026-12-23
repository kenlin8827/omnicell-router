import type { CatalogModel } from '../types.js';

/**
 * OpenRouter source — first-party model catalog with live pricing.
 * https://openrouter.ai/api/v1/models (public, no auth)
 *
 * NOTE: OpenRouter pricing is USD per TOKEN (string decimals) — converted to
 * the repository-wide USD per 1M convention here (×1e6).
 */

// The fetch/cache half of this module (`syncOpenRouter`) was deleted: `repository.ts:syncRemote`
// is the ONE dialer for every configured source, and a second network+cache path could only
// drift from it (it had no content digest, so it rewrote its store on every pass).
export const OPENROUTER_PROVIDER_ID = 'openrouter';

function toPerMillion(v: unknown): number | undefined {
  const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n * 1e6 : undefined;
}

/** Pure normalizer (unit-tested without network). */
export function normalizeOpenRouter(raw: { data?: any[] }): CatalogModel[] {
  const models: CatalogModel[] = [];
  for (const m of raw?.data ?? []) {
    if (!m?.id) continue;
    const params: string[] = Array.isArray(m.supported_parameters) ? m.supported_parameters : [];
    models.push({
      id: m.id,
      name: m.name || undefined,
      reasoning: params.includes('reasoning') || undefined,
      tool_call: params.includes('tools') || undefined,
      // OpenRouter's supported_parameters containing `temperature` IS a support
      // declaration; absence may mean "not declared" rather than "explicitly
      // unsupported", so emit only true — false's authoritative source is the
      // baseline catalog.
      temperature: params.includes('temperature') || undefined,
      limit: {
        context: m.context_length ?? m.top_provider?.context_length,
        output: m.top_provider?.max_completion_tokens,
      },
      cost: {
        input: toPerMillion(m.pricing?.prompt),
        output: toPerMillion(m.pricing?.completion),
        cache_read: toPerMillion(m.pricing?.input_cache_read ?? m.pricing?.internal_cache),
      },
      source: OPENROUTER_PROVIDER_ID,
    });
  }
  return models;
}

