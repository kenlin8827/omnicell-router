import { describe, it, expect } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import { registerConsoleRoutes } from '../../src/routes/console.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { PipelineOrchestrator } from '../../src/pipeline/orchestrator.js';
import { FinOpsTracker } from '../../src/metrics/finops-tracker.js';
import { getProviderDefsPath, writeProviderDefs } from '../../src/opencode/provider-defs.js';
import { catalogRepository } from '../../src/opencode/catalog/repository.js';
import { normalizeModelsDev } from '../../src/opencode/catalog/sources/models-dev.js';

/**
 * REGRESSION (ADR-0035 §3d): the console's model list is built from the catalog
 * AGGREGATE, while `kind` reaches routing through the REGISTRATION. The endpoint
 * must expose each row's `kind` and honour `?kind=` — otherwise the /models page
 * renders no kind badge and its kind filter has nothing to offer, which is
 * exactly the bug this file pins.
 */
describe('/api/admin/opencode/models exposes and filters by type', () => {
  it('every row carries kind, and ?kind= filters (chat includes the kind-less row)', async () => {
    // Seed the defs file: the provider's model universe.
    writeProviderDefs({
      kindprov: {
        name: 'KindProv',
        protocols: ['openai-chat'],
        options: { baseURL: 'https://api.type.test/v1', apiKey: 'sk-test' },
        models: {
          'chat-model': { name: 'Chat' },
          'embed-model': { name: 'Embed' },
          'tts-model': { name: 'TTS' },
        },
      },
    } as never);

    // Seed the catalog AGGREGATE (where kind lives). `opencode` is the builtin
    // baseline source id — model ENTRIES are only created by it.
    const fake = normalizeModelsDev({
      kindprov: {
        name: 'KindProv',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://api.type.test/v1',
        models: {
          'chat-model': { name: 'Chat' },
          'embed-model': { name: 'Embed', type: 'embedding' },
          'tts-model': { name: 'TTS', type: 'speech' },
        },
      },
    });
    (catalogRepository as never as { applyRemote: Function }).applyRemote(
      { id: 'opencode', type: 'provider-catalog', url: 'https://x', enabled: true, priority: 1 },
      { providers: fake },
      'network',
      Date.now(),
    );

    const app = Fastify();
    const registry = new ProviderRegistry(
      { port: 0, host: '127.0.0.1', models: [], baselineModel: '', fallback: { enabled: false, maxRetries: 0, escalateTier: 'plus', injectErrorContext: false } } as never,
      true,
    );
    registerConsoleRoutes(app, registry, new PipelineOrchestrator({} as never, registry, new FinOpsTracker()));
    await app.ready();

    const get = async (qs: string) => JSON.parse((await app.inject({ method: 'GET', url: `/api/admin/opencode/models?provider=kindprov${qs}` })).body);

    const all = await get('');
    const byId = Object.fromEntries(all.models.map((m: any) => [m.id, m]));
    expect(byId['embed-model'].type).toBe('embedding');
    expect(byId['tts-model'].type).toBe('speech');
    // A kind-less row is the documented `chat` default — it must stay in the list.
    expect(byId['chat-model'].type).toBeUndefined();

    const emb = await get('&type=embedding');
    expect(emb.total).toBe(1);
    expect(emb.models[0].id).toBe('embed-model');

    // `chat` matches the row with NO type (documented default).
    const chat = await get('&type=chat');
    expect(chat.total).toBe(1);
    expect(chat.models[0].id).toBe('chat-model');

    await app.close();
  });
});
