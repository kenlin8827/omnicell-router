import { describe, it, expect } from 'bun:test';
import Fastify from 'fastify';
import { registerConsoleRoutes } from '../../src/routes/console.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { catalogRepository } from '../../src/opencode/catalog/repository.js';
import { normalizeModelsDev } from '../../src/opencode/catalog/sources/models-dev.js';
import type { ModelRegistration } from '../../src/config/types.js';

/**
 * REGRESSION (ADR-0041 rule 2): the declared virtual window is a CONTRACT, not
 * a truncation guarantee. A member whose real catalog window is smaller than
 * its rung must be surfaced by the console's pre-save tiers check as a
 * `windowBelowRung` advisory — never enforced at runtime, never blocking the
 * save. A member at/above the rung, or one with no catalog window, is silent.
 */
describe('POST /api/admin/tiers/check — windowBelowRung advisory', () => {
  it('reports below-rung members, stays silent for unknown/at-rung windows', async () => {
    // catalog: the REAL windows live only here (a ModelRegistration has none).
    const fake = normalizeModelsDev({
      prov: {
        name: 'Prov',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://api.window.test/v1',
        models: {
          'small-model': { name: 'Small', limit: { context: 64_000 } },
          'big-model': { name: 'Big', limit: { context: 400_000 } },
          'unknown-model': { name: 'Unknown' }, // record exists, no window stated
        },
      },
    });
    (catalogRepository as never as { applyRemote: Function }).applyRemote(
      { id: 'models-dev', type: 'provider-catalog', url: 'https://x', enabled: true, priority: 1 },
      { providers: fake },
      'network',
      Date.now(),
    );

    const app = Fastify();
    const registry = new ProviderRegistry(
      { port: 0, host: '127.0.0.1', models: [], baselineModel: '', fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false } } as never,
      false,
    );
    const mk = (model: string): ModelRegistration => ({
      id: `prov/${model}`,
      provider: 'prov',
      upstreamModel: model,
      autoTier: true,
      pricing: { input: 1, output: 2, cacheRead: 0.1 },
    });
    for (const id of ['small-model', 'big-model', 'unknown-model', 'ghost-model']) {
      registry.registerModel(mk(id));
    }

    registerConsoleRoutes(app, registry, new PipelineOrchestrator({} as never, registry, new FinOpsTracker()));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/tiers/check',
      payload: {
        tiers: {
          pro: {
            members: [
              { pattern: 'prov/small-model' }, // 64K < pro's 400K → warning
              { pattern: 'prov/big-model' }, // 400K = rung → silent
              { pattern: 'prov/unknown-model' }, // no window stated → silent
              { pattern: 'prov/ghost-model' }, // no catalog record at all → silent
              { pattern: 'typo-*' }, // matches nothing → orphan only
            ],
          },
        },
      },
    });
    const body = JSON.parse(res.body);

    const below = body.warnings.filter((w: any) => w.kind === 'windowBelowRung');
    expect(below).toEqual([{ kind: 'windowBelowRung', tier: 'pro', model: 'prov/small-model', window: 64_000, rung: 400_000 }]);

    // Pre-existing warning kinds are unaffected by the new scan.
    expect(body.warnings.filter((w: any) => w.kind === 'orphan')).toEqual([{ kind: 'orphan', tier: 'pro', pattern: 'typo-*' }]);
    expect(body.warnings.filter((w: any) => w.kind === 'deadCombo')).toEqual([]);

    await app.close();
  });

  it('never warns when an unreadable catalog contributes nothing', async () => {
    const app = Fastify();
    const registry = new ProviderRegistry(
      { port: 0, host: '127.0.0.1', models: [], baselineModel: '', fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false } } as never,
      false,
    );
    registry.registerModel({ id: 'prov/any-model', provider: 'prov', upstreamModel: 'any-model', autoTier: true } as ModelRegistration);

    registerConsoleRoutes(app, registry, new PipelineOrchestrator({} as never, registry, new FinOpsTracker()));
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/admin/tiers/check',
      payload: { tiers: { lite: { members: [{ pattern: 'prov/any-model' }] } } },
    });
    const body = JSON.parse(res.body);
    expect(body.warnings).toEqual([]);

    await app.close();
  });
});
