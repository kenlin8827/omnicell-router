import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';
import { ProviderRegistry } from '../../src/providers/registry.js';
import { registrationModelsDevBlock } from '../../src/providers/virtual-meta.js';
import type { CatalogModel } from '../../src/opencode/catalog/types.js';
import type { ModelRegistration } from '../../src/config/types.js';

const TEST_KEY = 'sk-ocr-catalog-registration-test';
const authHeaders = (): Record<string, string> => ({ authorization: `Bearer ${TEST_KEY}` });

function registration(over: Partial<ModelRegistration> = {}): ModelRegistration {
  return {
    id: 'local/base',
    provider: 'local',
    upstreamModel: 'base',
    tier: 'pro',
    contextWindow: 64_000,
    maxOutputTokens: 4096,
    modalities: { input: ['text', 'image'], output: ['text'] },
    toolCall: true,
    structuredOutput: true,
    temperature: false,
    pricing: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0.25 },
    supportedReasoningEfforts: ['low', 'high'],
    reasoningDisableable: false,
    variants: [{ id: 'high', reasoningEffort: 'high' }],
    ...over,
  } as ModelRegistration;
}

describe('model catalog registration projection', () => {
  it('publishes concrete, variant and combo registration facts on /v1/models and /v1/catalog.json', async () => {
    const base = registration();
    const config = structuredClone(loadConfig());
    config.host = '127.0.0.1';
    config.webAuth = { enabled: false };
    config.apiKeys = [
      {
        id: 'key-catalog-registration-test',
        name: 'catalog registration fixture',
        key: TEST_KEY,
        role: 'user',
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ];
    config.tiers = {};
    config.models = [base];
    config.combos = [{ id: 'local-combo', models: ['local/base'] } as never];
    const registry = new ProviderRegistry(config, true);
    const { app } = createServer(config, true, registry, undefined, []);

    const modelsRes = await app.inject({ method: 'GET', url: '/v1/models', headers: authHeaders() });
    assert.equal(modelsRes.statusCode, 200);
    const rows = (modelsRes.json() as { data: Array<{ id: string; metadata: any }> }).data;

    const baseRow = rows.find((row) => row.id === 'local/base');
    assert.ok(baseRow, 'concrete row must be listed');
    assert.deepEqual(baseRow.metadata.limit, { context: 64_000, output: 4096 });
    assert.deepEqual(baseRow.metadata.modalities, {
      input: ['text', 'image'],
      output: ['text'],
    });
    assert.equal(baseRow.metadata.attachment, true);
    assert.equal(baseRow.metadata.tool_call, true);
    assert.equal(baseRow.metadata.structured_output, true);
    assert.equal(baseRow.metadata.temperature, false);
    assert.equal(baseRow.metadata.reasoning, true);
    assert.deepEqual(baseRow.metadata.reasoning_options, [{ type: 'effort', values: ['low', 'high'] }]);
    assert.deepEqual(baseRow.metadata.cost, {
      input: 1,
      output: 2,
      cache_read: 0.5,
      cache_write: 0.25,
    });

    const variantRow = rows.find((row) => row.id === 'local/base-high');
    assert.ok(variantRow, 'variant sibling must be listed');
    assert.equal(variantRow.metadata.reasoning, false);
    assert.deepEqual(variantRow.metadata.reasoning_options, [{ type: 'effort', values: ['high'] }]);
    assert.deepEqual(variantRow.metadata.limit, { context: 64_000, output: 4096 });
    assert.deepEqual(variantRow.metadata.modalities, {
      input: ['text', 'image'],
      output: ['text'],
    });
    assert.equal(variantRow.metadata.tool_call, true);
    assert.equal(variantRow.metadata.structured_output, true);
    assert.equal(variantRow.metadata.temperature, false);
    assert.deepEqual(variantRow.metadata.cost, {
      input: 1,
      output: 2,
      cache_read: 0.5,
      cache_write: 0.25,
    });

    const comboRow = rows.find((row) => row.id === 'local-combo');
    assert.ok(comboRow, 'combo row must be listed');
    assert.equal(comboRow.metadata.limit.context, 64_000);
    assert.equal(comboRow.metadata.limit.output, 4096);
    assert.deepEqual(comboRow.metadata.modalities.input, ['text', 'image']);
    assert.equal(comboRow.metadata.reasoning, true);

    const catalogRes = await app.inject({ method: 'GET', url: '/v1/catalog.json', headers: authHeaders() });
    assert.equal(catalogRes.statusCode, 200);
    const providers = catalogRes.json() as Record<string, any>;
    assert.deepEqual(providers.local.models.base.limit, { context: 64_000, output: 4096 });
    assert.equal(providers.local.models.base.attachment, true);
    assert.equal(providers.local.models.base.reasoning, true);
    assert.equal(providers.local.models['base-high'].reasoning, false);
    assert.deepEqual(providers.local.models['base-high'].reasoning_options, [
      { type: 'effort', values: ['high'] },
    ]);
    assert.equal(providers.local.models['base-high'].limit.context, 64_000);
    assert.ok(providers['omnicell-router'].models['local-combo']);
  });

  it('catalog facts are the fallback while explicit registration facts win in the shared block', () => {
    const cat = {
      id: 'm',
      name: 'Catalog Model',
      source: 'config',
      attachment: true,
      limit: { context: 1_000_000, output: 131_072, input: 1000 },
      modalities: { input: ['text'], output: ['text'] },
      tool_call: true,
      structured_output: true,
      temperature: true,
      reasoning: false,
      reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'high'] }],
      cost: { input: 2, output: 8, cache_read: 0.5, cache_write: 1 },
    } as CatalogModel;
    const reg = registration({
      id: 'local/m',
      modalities: { input: ['text'], output: ['text', 'audio'] },
      toolCall: false,
      structuredOutput: false,
      temperature: false,
      pricing: { input: 1, output: 2, cacheRead: 0.1 },
    });
    const block = registrationModelsDevBlock(reg, cat);
    assert.deepEqual(block.limit, { context: 64_000, output: 4096, input: 1000 });
    assert.deepEqual(block.modalities, { input: ['text'], output: ['text', 'audio'] });
    assert.equal(block.attachment, false, 'explicit registration input denial beats catalog attachment');
    assert.equal(block.tool_call, false);
    assert.equal(block.structured_output, false);
    assert.equal(block.temperature, false);
    assert.deepEqual(block.cost, { input: 1, output: 2, cache_read: 0.1 });
    assert.equal(block.reasoning, false, 'explicit catalog reasoning denial is preserved');
    assert.equal(block.reasoning_options, undefined, 'a false reasoning declaration carries no level table');
  });

  it('overlays catalog reasoning with the resolved registration ladder and constrains always-think options', () => {
    const cat = {
      id: 'm',
      name: 'Catalog Model',
      source: 'config',
      reasoning: true,
    } as CatalogModel;
    const withLadder = registrationModelsDevBlock(
      registration({ id: 'local/m', supportedReasoningEfforts: ['low', 'high'], reasoningDisableable: false }),
      cat
    );
    assert.equal(withLadder.reasoning, true);
    assert.deepEqual(withLadder.reasoning_options, [{ type: 'effort', values: ['low', 'high'] }]);

    const replaced = registrationModelsDevBlock(
      registration({
        id: 'local/m',
        supportedReasoningEfforts: ['none', 'low', 'high'],
        reasoningDisableable: false,
      }),
      {
        ...cat,
        reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'high'] }, { type: 'toggle' }],
      } as CatalogModel
    );
    assert.deepEqual(replaced.reasoning_options, [{ type: 'effort', values: ['low', 'high'] }]);

    const filtered = registrationModelsDevBlock(
      registration({
        id: 'local/m',
        supportedReasoningEfforts: undefined,
        supportsReasoningEffort: false,
        reasoningDisableable: false,
      }),
      {
        ...cat,
        reasoningOptions: [{ type: 'effort', values: ['none', 'low'] }, { type: 'toggle' }],
      } as CatalogModel
    );
    assert.equal(filtered.reasoning, true);
    assert.deepEqual(filtered.reasoning_options, [{ type: 'effort', values: ['low'] }]);
  });

  it('without a catalog row the block publishes a boolean reasoning flag and the resolved ladder', () => {
    const reg = registration({ id: 'local/no-cat', modalities: { input: ['text'], output: ['text'] } });
    const block = registrationModelsDevBlock(reg, undefined);
    assert.equal(block.reasoning, true);
    assert.deepEqual(block.reasoning_options, [{ type: 'effort', values: ['low', 'high'] }]);
    assert.deepEqual(block.limit, { context: 64_000, output: 4096 });
    assert.deepEqual(block.modalities, { input: ['text'], output: ['text'] });
    assert.equal(block.attachment, false);
    assert.deepEqual(block.cost, { input: 1, output: 2, cache_read: 0.5, cache_write: 0.25 });

    const toggle = registrationModelsDevBlock(
      registration({ supportedReasoningEfforts: [], reasoningDisableable: true }),
      undefined
    );
    assert.equal(toggle.reasoning, false);
    assert.equal(toggle.reasoning_options, undefined);

    const alwaysThink = registrationModelsDevBlock(
      registration({ supportedReasoningEfforts: [], reasoningDisableable: false }),
      undefined
    );
    assert.equal(alwaysThink.reasoning, true);
    assert.equal(alwaysThink.reasoning_options, undefined);
  });
});
