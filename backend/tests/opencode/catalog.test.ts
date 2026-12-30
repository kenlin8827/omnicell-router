import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveConfig } from '../../src/config/index.js';
import { normalizeModelsDev, modelsDevLogoUrl } from '../../src/opencode/catalog/sources/models-dev.js';
import { normalizeOpenRouter, OPENROUTER_PROVIDER_ID } from '../../src/opencode/catalog/sources/openrouter.js';
import { writeProviderDefs } from '../../src/opencode/provider-defs.js';
import {
  mergeModels,
  CatalogRepository,
  isCustomProvider,
  catalogFactsSignature,
  inheritCatalogModelFacts,
  pruneEmptyCatalogFacts,
} from '../../src/opencode/catalog/repository.js';
import { readCacheFile, writeCacheFile } from '../../src/opencode/catalog/cache.js';
import { readOcrStore, writeOcrStore } from '../../src/opencode/catalog/ocr-store.js';
import { readOverridesStore, upsertOverride, removeOverride } from '../../src/opencode/catalog/overrides-store.js';
import { ocrCredentialsFile, resolveDefaultPaths } from '../../src/opencode/credentials/paths.js';
import { resetCredentialStoreForTests } from '../../src/opencode/credentials/factory.js';
import { isAllowedLogoUrl, localLogoApiPath, getLogoCached, writeLogoCache } from '../../src/opencode/catalog/logos.js';
import { resolveSources, parseByType, normalizeOpenAICompatible } from '../../src/opencode/catalog/sources/registry.js';
import { BUILTIN_SOURCE_ID } from '../../src/config/types.js';
import {
  CATALOG_SYNC_INTERVAL_MIN_MS,
  CATALOG_SYNC_RETRY_MS,
  DEFAULT_CATALOG_SYNC_INTERVAL_MS,
} from '../../src/config/defaults.js';
import { effortLadderFor } from '../../src/providers/boot-direct.js';
import { catalogDisableable } from '../../src/opencode/catalog/reasoning-declaration.js';
import { modelsDevBlock } from '../../src/providers/virtual-meta.js';
import { EFFORT_LADDER } from '../../src/types/router.js';
import type { CatalogModel } from '../../src/opencode/catalog/types.js';

describe('Catalog sources & repository', () => {
  let tmpDir: string;
  let oldCacheHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-catalog-'));
    oldCacheHome = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = tmpDir;
    process.env.OCR_CATALOG_PATH = path.join(tmpDir, 'catalog-merged.json');
  });

  afterEach(() => {
    if (oldCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCacheHome;
    delete process.env.OCR_CATALOG_PATH;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('normalizes models.dev providers into the OpenCode schema (identity passthrough)', () => {
    const records = normalizeModelsDev({
      anthropic: {
        id: 'anthropic',
        name: 'Anthropic',
        npm: '@ai-sdk/anthropic',
        api: 'https://api.anthropic.com/v1',
        env: ['ANTHROPIC_API_KEY'],
        models: {
          'claude-haiku': {
            name: 'Claude Haiku',
            reasoning: true,
            tool_call: true,
            temperature: true,
            reasoning_options: [{ type: 'budget_tokens', min: 1024 }],
            limit: { context: 200000, input: 180000, output: 64000 },
            cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
            structured_output: true,
            status: 'beta',
            description: 'Fast Claude model',
            family: 'claude',
            release_date: '2025-10-15',
            last_updated: '2026-01-01',
            open_weights: false,
            knowledge: '2025-07',
            canonical_model_id: 'anthropic/claude-haiku',
            interleaved: { field: 'reasoning_content' },
            experimental: { modes: { fast: { cost: { input: 2 } } } },
          },
          // Next-gen Claude: the raw models.dev data explicitly marks temperature:false
          'claude-opus-5': {
            name: 'Claude Opus 5',
            reasoning: true,
            temperature: false,
            reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }],
          },
        },
      },
      broken: null,
    });

    expect(records.length).toBe(1);
    const a = records[0];
    expect(a.id).toBe('anthropic');
    expect(a.protocols).toEqual(['anthropic-messages']); // @ai-sdk/anthropic → protocol id at ingest
    expect(a.logo).toBe('https://models.dev/logos/anthropic.svg');
    const m = a.models[0];
    expect(m.source).toBe('models-dev');
    expect(m.tool_call).toBe(true);
    expect(m.reasoning).toBe(true);
    expect(m.limit).toEqual({ context: 200000, input: 180000, output: 64000 });
    expect(m.cost).toEqual({ input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 });
    // Tri-state capability flag + reasoning_options preserved verbatim
    expect(m.temperature).toBe(true);
    expect(m.reasoningOptions).toEqual([{ type: 'budget_tokens', min: 1024 }]);
    // Full models.dev schema passthrough (capability bits + display metadata)
    expect(m.structured_output).toBe(true);
    expect(m.status).toBe('beta');
    expect(m.description).toBe('Fast Claude model');
    expect(m.family).toBe('claude');
    expect(m.release_date).toBe('2025-10-15');
    expect(m.last_updated).toBe('2026-01-01');
    expect(m.open_weights).toBeUndefined(); // false collapses to absent (true-only flag)
    expect(m.knowledge).toBe('2025-07');
    expect(m.canonical_model_id).toBe('anthropic/claude-haiku');
    expect(m.interleaved).toEqual({ field: 'reasoning_content' });
    expect(m.experimental).toEqual({ modes: { fast: { cost: { input: 2 } } } });
    const opus5 = a.models.find((x) => x.id === 'claude-opus-5');
    expect(opus5?.temperature).toBe(false); // explicitly unsupported — must not collapse to missing
    expect(opus5?.reasoningOptions).toEqual([{ type: 'effort', values: ['low', 'high', 'max'] }]);
    expect(modelsDevLogoUrl('deepseek')).toBe('https://models.dev/logos/deepseek.svg');
  });

  it('keeps an EMPTY reasoning_options array as a declared "always-on, no control" fact', () => {
    // models.dev requires reasoning_options when reasoning:true, and [] means
    // "always-on, the caller has no level control". Folding [] into undefined
    // would let the legacy boolean expansion advertise all seven levels on
    // 971 always-on catalog rows (ADR-0035 rule 3) — the value must survive.
    const [p] = normalizeModelsDev({
      minimax: {
        name: 'MiniMax',
        models: {
          'MiniMax-M2': { reasoning: true, reasoning_options: [] },
          'MiniMax-M3': { reasoning: true, reasoning_options: [{ type: 'toggle' }] },
          'legacy': { reasoning: true }, // field genuinely absent
        },
      },
    });
    const byId = (id: string) => p.models.find((m) => m.id === id);
    expect(byId('MiniMax-M2')?.reasoningOptions).toEqual([]);
    expect(byId('MiniMax-M3')?.reasoningOptions).toEqual([{ type: 'toggle' }]);
    expect(byId('legacy')?.reasoningOptions).toBeUndefined();
    // The resolver must then advertise no levels for the always-on row.
    expect(effortLadderFor(byId('MiniMax-M2'), true)).toEqual([]);
  });

  it("captures models.dev `type` so non-text models can be excluded", () => {
    // `modalities.output` is not a substitute: embedding/ASR rows declare
    // `output: ['text']`, so only the `type` distinguishes them.
    const [p] = normalizeModelsDev({
      openai: {
        name: 'OpenAI',
        models: {
          'gpt-5': { reasoning: true, modalities: { input: ['text'], output: ['text'] } },
          'text-embedding-3': { type: 'embedding', modalities: { input: ['text'], output: ['text'] } },
          'whisper-1': { type: 'transcription', modalities: { input: ['audio'], output: ['text'] } },
        },
      },
    });
    const byId = (id: string) => p.models.find((m) => m.id === id);
    expect(byId('gpt-5')?.type).toBeUndefined(); // absent = chat default
    expect(byId('text-embedding-3')?.type).toBe('embedding');
    expect(byId('whisper-1')?.type).toBe('transcription');
  });

  it('translates catalog npm to a protocol id and leaves unknown packages alone', () => {
    const records = normalizeModelsDev({
      zen: {
        name: 'Zen',
        npm: '@ai-sdk/openai-compatible',
        models: {
          'gpt-6-luna': { name: 'Luna', provider: { npm: '@ai-sdk/openai' } },
          'already': { name: 'Already', provider: { npm: 'openai-responses' } },
          'mystery': { name: 'Mystery', provider: { npm: '@ai-sdk/not-a-protocol' } },
          'opencode-pkg': { name: 'From v2', provider: { npm: '@opencode/ai/providers/google' } },
        },
      },
    });
    const zen = records[0];
    expect(zen.protocols).toEqual(['openai-chat']);
    expect(zen.models.find((m) => m.id === 'gpt-6-luna')?.protocols).toEqual(['openai-responses']);
    expect(zen.models.find((m) => m.id === 'already')?.protocols).toEqual(['openai-responses']);
    expect(zen.models.find((m) => m.id === 'mystery')?.protocols).toEqual(['@ai-sdk/not-a-protocol']);
    expect(zen.models.find((m) => m.id === 'opencode-pkg')?.protocols).toEqual(['google-gemini']);
  });

  it('migrates a legacy override npm slot through the v2 hop and normalizes protocol ids on write', () => {
    const file = path.join(path.dirname(process.env.OCR_CATALOG_PATH!), 'overrides.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        updated: 1,
        models: { 'anthropic||claude': { npm: '@ai-sdk/anthropic', name: 'Claude' } },
      }),
    );
    expect(readOverridesStore()?.models['anthropic||claude']?.protocols).toEqual(['anthropic-messages']);
    // The boot hop rewrites the retired spelling onto disk — no npm remains.
    const migrated = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(migrated.version).toBe(2);
    expect(migrated.models['anthropic||claude']).toEqual({ name: 'Claude', protocols: ['anthropic-messages'] });
    upsertOverride('anthropic', 'claude', { protocols: ['@ai-sdk/openai'] });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).models['anthropic||claude'].protocols).toEqual(['openai-responses']);
  });

  it('normalizes OpenRouter models converting $/token pricing to $/1M', () => {
    const models = normalizeOpenRouter({
      data: [
        {
          id: 'openai/gpt-4o',
          name: 'OpenAI: GPT-4o',
          context_length: 128000,
          pricing: { prompt: '0.0000025', completion: '0.00001', input_cache_read: '0.00000125' },
          top_provider: { max_completion_tokens: 16384 },
          supported_parameters: ['tools', 'temperature'],
        },
        {
          id: 'deepseek/deepseek-r1',
          name: 'DeepSeek: R1',
          pricing: { prompt: '0.0000005', completion: '0.000002' },
          supported_parameters: ['reasoning', 'tools'],
        },
        { no_id: true },
      ],
    });

    expect(models.length).toBe(2);
    const gpt = models[0];
    expect(gpt.cost?.input).toBeCloseTo(2.5, 6); // $/1M
    expect(gpt.cost?.output).toBeCloseTo(10, 6);
    expect(gpt.cost?.cache_read).toBeCloseTo(1.25, 6);
    expect(gpt.limit?.context).toBe(128000);
    expect(gpt.limit?.output).toBe(16384);
    expect(gpt.tool_call).toBe(true);
    expect(gpt.reasoning).toBeUndefined();
    // supported_parameters containing temperature → declared supported; absent → undefined (never false)
    expect(gpt.temperature).toBe(true);
    expect(models[1].reasoning).toBe(true);
    expect(models[1].temperature).toBeUndefined();
  });

  it('maps reasoning_options to supportedReasoningEfforts (effort intersect / budget window / toggle / always-on)', () => {
    // effort: intersect with EFFORT_LADDER ('max' is declared on the anthropic wire and survives the intersection)
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'effort', values: ['low', 'high', 'max'] }] } as CatalogModel, true)
    ).toEqual(['low', 'high', 'max']);
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'effort', values: ['unknown-level'] }] } as CatalogModel, true)
    ).toEqual([]); // empty intersection → explicit "no level control" (never undefined)
    // budget → the window maps onto the ladder (a budget IS a control on the
    // native-budget wire). The ladder stays INSIDE the window: `min > 0` drops
    // `none` (zero out of range) AND `minimal` (512 < 1024); `max` drops levels
    // beyond the funded window. Nothing is invented — every rung is a budget the
    // model accepts.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', min: 1024 }] } as CatalogModel, true)
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'budget_tokens' }] } as CatalogModel, true)
    ).toEqual(EFFORT_LADDER); // no min ⇒ zero legal
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', min: 0, max: 24576 }] } as CatalogModel, true)
    ).toEqual(['none', 'minimal', 'low', 'medium', 'high']); // xhigh 32768 > 24576 dropped
    expect(effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'toggle' }] } as CatalogModel, true)).toEqual([]);
    // toggle + budget (Gemini 2.5 Flash / claude-haiku): off exists (toggle) AND
    // the window is a real control — the ladder is served, `none` included.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'toggle' }, { type: 'budget_tokens', min: 0, max: 24576 }] } as CatalogModel, true)
    ).toEqual(['none', 'minimal', 'low', 'medium', 'high']);
    // EMPTY options = models.dev's "always-on, no caller control" — NOT the
    // legacy boolean expansion, or 971 catalog rows would advertise 7 levels.
    expect(effortLadderFor({ id: 'm', reasoningOptions: [] } as CatalogModel, true)).toEqual([]);
    // legacy data with NO options field at all: the boolean expands
    expect(effortLadderFor({ id: 'm' } as CatalogModel, true)).toEqual(EFFORT_LADDER);
    expect(effortLadderFor({ id: 'm' } as CatalogModel, false)).toBeUndefined();
  });

  it('restores the none rung from a declared toggle beside a table (claude-opus-5 shape)', () => {
    // models.dev spells "off exists" as a `toggle` when the effort table omits
    // `none`; the ladder must carry it so a client off reaches the wire.
    expect(
      effortLadderFor(
        { id: 'm', reasoningOptions: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high', 'max'] }] } as CatalogModel,
        true
      )
    ).toEqual(['none', 'low', 'high', 'max']);
    // A table that ALREADY spells none is unchanged (no duplicate rung).
    expect(
      effortLadderFor(
        { id: 'm', reasoningOptions: [{ type: 'toggle' }, { type: 'effort', values: ['none', 'low'] }] } as CatalogModel,
        true
      )
    ).toEqual(['none', 'low']);
  });

  it('derives the always-think fact from table SHAPE, and reads budget.min ONLY for a budget-only row', () => {
    // A budget-ONLY row's `min` is the window's lower bound: `min > 0` means a
    // zero budget is out of range ⇒ the model always thinks (Gemini 2.5 Pro,
    // Anthropic native shape). `min ≤ 0` ⇒ zero is legal ⇒ off exists.
    expect(
      catalogDisableable({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', min: 128 }] } as CatalogModel)
    ).toBe(false);
    expect(
      catalogDisableable({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', min: 0 }] } as CatalogModel)
    ).toBe(true);
    // …but `min` beside an EFFORT TABLE is a relay's thinking-ON floor, not the
    // off fact (162 rows: effort:[low..max] + budget_min:1024, all disableable).
    expect(
      catalogDisableable({
        id: 'm',
        reasoningOptions: [{ type: 'effort', values: ['low', 'medium', 'high'] }, { type: 'budget_tokens', min: 1024 }],
      } as CatalogModel)
    ).toBe(false); // table without none and no toggle ⇒ always-think, regardless of min
    expect(
      catalogDisableable({
        id: 'm',
        reasoningOptions: [{ type: 'toggle' }, { type: 'effort', values: ['low', 'high'] }, { type: 'budget_tokens', min: 1024 }],
      } as CatalogModel)
    ).toBe(true); // toggle beside the table ⇒ off
    // The REAL always-think table shape (no toggle, no budget): OpenAI gpt-5.
    expect(
      catalogDisableable({ id: 'm', reasoningOptions: [{ type: 'effort', values: ['low', 'high'] }] } as CatalogModel)
    ).toBe(false);
    // toggle ⇒ off allowed; table carrying none ⇒ off allowed.
    expect(catalogDisableable({ id: 'm', reasoningOptions: [{ type: 'toggle' }] } as CatalogModel)).toBe(true);
    expect(
      catalogDisableable({ id: 'm', reasoningOptions: [{ type: 'effort', values: ['none', 'high'] }] } as CatalogModel)
    ).toBe(true);
  });

  it('maps a budget window onto the ladder; a budget-only row is not "no control"', () => {
    // A budget IS a control (it becomes the native thinking budget on Gemini /
    // Anthropic). The ladder stays INSIDE the window on both ends: `max` caps
    // the top rung, `min` raises the bottom (a rung whose budget is below the
    // vendor floor is one it rejects), and `min > 0` with no toggle forbids
    // `none` entirely. Never an invented rung: each maps to a real budget.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', min: 0, max: 24576 }] } as CatalogModel, true)
    ).toEqual(['none', 'minimal', 'low', 'medium', 'high']);
    // min 1024 rejects `none` (zero out of range) AND `minimal` (512 < 1024).
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', min: 1024 }] } as CatalogModel, true)
    ).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    // Gemini 2.5 Pro: min 128 (minimal 512 ≥ 128, so it survives), max 32768.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', min: 128, max: 32768 }] } as CatalogModel, true)
    ).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh']);
    // A tiny ceiling keeps a rung instead of an empty ladder.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'budget_tokens', max: 100 }] } as CatalogModel, true)
    ).toEqual(['none']);
    // `none` stays available when a toggle says off exists, even with min > 0.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'toggle' }, { type: 'budget_tokens', min: 1024 }] } as CatalogModel, true)
    ).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('withholds none from EVERY ladder branch when the def says the model always thinks (ADR-0035)', () => {
    const noNone = [...EFFORT_LADDER].filter((e) => e !== 'none');
    // Boolean-only expansion: the bare reasoning flag must not re-admit none.
    expect(effortLadderFor({ id: 'm', reasoningDisableable: false } as CatalogModel, true)).toEqual(noNone);
    // A STALE table carrying none on a declared always-think model: stripped.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'high'] }], reasoningDisableable: false } as CatalogModel, true)
    ).toEqual(['low', 'high']);
    // Contradictory only-none table: empties under the strip, stays EMPTY —
    // never falls back to a ladder that re-admits the forbidden level.
    expect(
      effortLadderFor({ id: 'm', reasoningOptions: [{ type: 'effort', values: ['none'] }], reasoningDisableable: false } as CatalogModel, true)
    ).toEqual([]);
    // Off allowed / not stated: unchanged behavior.
    expect(effortLadderFor({ id: 'm', reasoningDisableable: true } as CatalogModel, true)).toEqual(EFFORT_LADDER);
  });

  it('the public catalog block strips none for an always-think model (display matches routing, ADR-0035)', () => {
    // A stale/override table carrying none must not be ADVERTISED as offering
    // thinking-off when routing withholds it.
    const block = modelsDevBlock({
      id: 'm',
      reasoning: true,
      reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'high'] }],
      reasoningDisableable: false,
    } as CatalogModel);
    expect(block.reasoning_options).toEqual([{ type: 'effort', values: ['low', 'high'] }]);
    // A contradictory only-none table empties → the option is dropped, not re-published.
    const empty = modelsDevBlock({
      id: 'm',
      reasoning: true,
      reasoningOptions: [{ type: 'effort', values: ['none'] }],
      reasoningDisableable: false,
    } as CatalogModel);
    expect(empty.reasoning_options).toEqual([]);
    // Off allowed / not stated: the table is published verbatim.
    const open = modelsDevBlock({
      id: 'm',
      reasoning: true,
      reasoningOptions: [{ type: 'effort', values: ['none', 'low'] }],
    } as CatalogModel);
    expect(open.reasoning_options).toEqual([{ type: 'effort', values: ['none', 'low'] }]);
    // A `toggle` carried beside the table asserts OFF is available — exactly
    // what an always-think model denies — so it is dropped, and a table that
    // empties under the none-strip becomes the honest empty declaration.
    const toggled = modelsDevBlock({
      id: 'm',
      reasoning: true,
      reasoningOptions: [{ type: 'toggle' }, { type: 'effort', values: ['none', 'low', 'high'] }],
      reasoningDisableable: false,
    } as CatalogModel);
    expect(toggled.reasoning_options).toEqual([{ type: 'effort', values: ['low', 'high'] }]);
    const emptied = modelsDevBlock({
      id: 'm',
      reasoning: true,
      reasoningOptions: [{ type: 'toggle' }],
      reasoningDisableable: false,
    } as CatalogModel);
    expect(emptied.reasoning_options).toEqual([]); // always-on, no toggle advertised
  });

  it('the PUBLISHED block derives the always-think fact from the declaration (parity with routing)', () => {
    // A raw models.dev row carries no `reasoningDisableable`; routing derives
    // "always-think" from the table shape. The published block must do the SAME
    // or it advertises `none` on a model that 400s it (display≠routing).
    const noNone = modelsDevBlock({
      id: 'gpt-6-astra',
      reasoning: true,
      reasoningOptions: [{ type: 'effort', values: ['minimal', 'low', 'medium', 'high'] }],
    } as CatalogModel);
    // The table never had `none`, so nothing to strip — but the routing ladder
    // (minimal..high) matches, and no `none` is invented by the block.
    expect(noNone.reasoning_options).toEqual([{ type: 'effort', values: ['minimal', 'low', 'medium', 'high'] }]);
    expect((noNone.reasoning_options as { values: string[] }[])[0].values).not.toContain('none');
    // A toggle beside a no-none table on an ALWAYS-THINK row: the derived fact
    // drops the toggle (which asserts off) even though the row never set the
    // field. This is the exact drift the derived read closes.
    const derived = modelsDevBlock({
      id: 'm',
      reasoning: true,
      reasoningOptions: [{ type: 'effort', values: ['low', 'high'] }], // no toggle, no none
    } as CatalogModel);
    expect(derived.reasoning_options).toEqual([{ type: 'effort', values: ['low', 'high'] }]);
    // A table carrying `none` PLUS a budget: the budget does NOT cancel the
    // always-think derivation (only a toggle or a budget at the `effort` level
    // would; here a table without a toggle and with a budget is NOT always-think
    // — so this row is actually off-ALLOWED because it spells `none` explicitly).
    // Verified: a derivation that returns `true` from the table's `none` keeps
    // the row verbatim.
    const relay = modelsDevBlock({
      id: 'm',
      reasoning: true,
      reasoningOptions: [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }, { type: 'budget_tokens', min: 1024 }],
    } as CatalogModel);
    expect(relay.reasoning_options).toEqual([
      { type: 'effort', values: ['none', 'low', 'medium', 'high'] },
      { type: 'budget_tokens', min: 1024 },
    ]);
  });

  it('preserves explicit temperature:false through fill-missing merge (first non-blank wins)', () => {
    const backfilled = mergeModels(
      [{ id: 'x', source: 'config' }],
      [{ id: 'x', temperature: false, source: 'openrouter' }]
    );
    expect(backfilled[0].temperature).toBe(false); // missing → backfilled from false
    const kept = mergeModels(
      [{ id: 'z', temperature: true, source: 'config' }],
      [{ id: 'z', temperature: false, source: 'openrouter' }]
    );
    expect(kept[0].temperature).toBe(true); // first source already declared → later source does not override
    const keptFalse = mergeModels(
      [{ id: 'w', temperature: false, source: 'config' }],
      [{ id: 'w', temperature: true, source: 'openrouter' }]
    );
    expect(keptFalse[0].temperature).toBe(false); // false is a non-blank value, so it is never overwritten
  });

  it('merges model lists fill-missing-only: first non-blank value wins, source kept', () => {
    const first: CatalogModel[] = [
      { id: 'a', name: 'A', reasoning: true, cost: { input: 1 }, limit: { context: 200000 }, source: 'config' },
      { id: 'b', name: 'B', source: 'config' },
    ];
    const later: CatalogModel[] = [
      { id: 'a', name: 'A-override-ignored', cost: { input: 99, output: 9 }, limit: { context: 1, output: 8192 }, source: 'openrouter' },
      { id: 'c', name: 'C', source: 'openrouter' },
    ];
    const merged = mergeModels(first, later);
    expect(merged.length).toBe(3);
    const a = merged.find((m) => m.id === 'a');
    expect(a?.name).toBe('A'); // first non-blank wins — later sources never overwrite
    expect(a?.source).toBe('config'); // creating source kept
    expect(a?.cost?.input).toBe(1); // non-blank kept
    expect(a?.cost?.output).toBe(9); // blank filled from later source
    expect(a?.limit?.context).toBe(200000); // kept
    expect(a?.limit?.output).toBe(8192); // filled
    expect(merged.find((m) => m.id === 'b')?.name).toBe('B');
    expect(merged.find((m) => m.id === 'c')?.source).toBe('openrouter');
  });

  it('treats 0 and empty containers as unset (fillable by later sources)', () => {
    const merged = mergeModels(
      [{ id: 'x', cost: { input: 0 }, limit: {}, source: 'config' }],
      [{ id: 'x', cost: { input: 5 }, limit: { context: 4096 }, source: 'openrouter' }]
    );
    expect(merged[0].cost?.input).toBe(5); // zero → fillable
    expect(merged[0].limit?.context).toBe(4096); // empty container → fillable
  });

  it('lockedModels anchor locally maintained values (including explicit zeros)', () => {    const local: CatalogModel[] = [
      { id: 'plan-model', name: 'Subscription', cost: { input: 0, output: 0 }, source: 'config' },
    ];
    const remote: CatalogModel[] = [
      { id: 'plan-model', name: 'Subscription', cost: { input: 5, output: 15 }, limit: { context: 200000 }, source: 'models-dev' },
    ];

    // unlocked: 0 is "unset" → backfilled from the remote source (existing semantics)
    const unlocked = mergeModels(local, remote);
    expect(unlocked[0].cost?.input).toBe(5);

    // locked: the locally maintained definition stands untouched — zeros included
    const locked = mergeModels(local, remote, new Set(['plan-model']));
    expect(locked[0].cost?.input).toBe(0);
    expect(locked[0].cost?.output).toBe(0);
    expect(locked[0].limit?.context).toBeUndefined(); // overlay contributed nothing
    expect(locked[0].source).toBe('config');

    // locked ids with NO local entry are unaffected (new models still enter)
    const onlyRemote = mergeModels([], remote, new Set(['plan-model']));
    expect(onlyRemote[0].cost?.input).toBe(5);
  });

  it('ocr store round-trips and validates shape (static local database)', () => {
    expect(readOcrStore()).toBeNull(); // no file yet

    const providers = [
      {
        id: 'anthropic',
        name: 'Anthropic',
        custom: false,
        connected: false,
        sources: ['config', 'models-dev'],
        models: [{ id: 'claude-haiku-4-5', cost: { input: 1 }, source: 'models-dev' }],
      },
    ];
    writeOcrStore('sig-1', providers as any);
    const store = readOcrStore();
    expect(store?.version).toBe(6);
    expect(store?.sig).toBe('sig-1');
    expect(store?.builtAt).toBeGreaterThan(0);
    expect(store?.providers[0].id).toBe('anthropic');
    expect(store?.providers[0].models[0].cost?.input).toBe(1);

    // A version other than 6 is discarded (rebuild path kicks in).
    fs.writeFileSync(process.env.OCR_CATALOG_PATH!, JSON.stringify({ version: 5, sig: 'x', builtAt: Date.now(), providers: [] }), 'utf8');
    expect(readOcrStore()).toBeNull();

    // corrupt file → treated as absent
    fs.writeFileSync(process.env.OCR_CATALOG_PATH!, '{broken', 'utf8');
    expect(readOcrStore()).toBeNull();
  });

  it('caches catalog payloads to disk (round-trip + stale-on-error)', () => {
    writeCacheFile('unit-test-src', [{ hello: 'world' }]);
    const read = readCacheFile<any[]>('unit-test-src');
    expect(read?.fetchedAt).toBeGreaterThan(0);
    expect(read?.data[0].hello).toBe('world');
    expect(readCacheFile('missing-src')).toBeNull();
  });

  it('leaves the source payload pristine when the aggregate fills blanks', async () => {
    // Aggregation steps 3d (cross-provider inheritance) and 3e (the override plane) ASSIGN
    // onto model entries. If those entries are the payload's own objects the writes land
    // inside the stored source data: the console's source view shows gateway-inherited
    // values as what the origin sent, and — because `applyRemote` keeps the previous
    // payload when the content digest is unchanged — an override that is later REMOVED
    // never reverts while the upstream bytes stay stable.
    writeCacheFile(`catalog/${BUILTIN_SOURCE_ID}`, {
      providers: [
        {
          id: 'alpha',
          name: 'Alpha',
          // `sources` on every record, exactly as `normalizeModelsDev` stamps it: the
          // aggregate reads it for the custom badge, and a record without one is a shape
          // no normalizer emits.
          sources: [BUILTIN_SOURCE_ID],
          models: [{ id: 'alpha/claude-x', name: 'Claude X', cost: { input: 5, output: 10 }, limit: { context: 2000 } }],
        },
        { id: 'beta', name: 'Beta', sources: [BUILTIN_SOURCE_ID], models: [{ id: 'beta/claude-x', name: 'Claude X Beta' }] },
      ],
    });
    const repo = new CatalogRepository();
    repo.applyConfig({
      sources: [{ id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: 'http://127.0.0.1:9/api.json', enabled: true, priority: 10 }],
    });
    await repo.syncTick();
    const rawBeta = () => repo.sourceData(BUILTIN_SOURCE_ID).providers?.find((p) => p.id === 'beta')!.models![0];
    // The aggregate DID inherit...
    expect((await repo.getProvider('beta'))!.models[0].cost?.input).toBe(5);
    // ...and the payload it inherited into is untouched.
    expect(rawBeta().cost).toBeUndefined();
    expect(rawBeta().name).toBe('Claude X Beta');

    upsertOverride('beta', 'beta/claude-x', { name: 'OVERRIDDEN' });
    await repo.syncTick();
    expect((await repo.getProvider('beta'))!.models[0].name).toBe('OVERRIDDEN');
    removeOverride('beta', 'beta/claude-x');
    await repo.syncTick();
    expect((await repo.getProvider('beta'))!.models[0].name).toBe('Claude X Beta');
    expect(rawBeta().name).toBe('Claude X Beta');
    repo.stop();
  });

  it('replays the nested baseline cache of the previous build', async () => {
    // A baseline rename orphans a cache file, because the cache is keyed by the RESOLVED row
    // id. On an OFFLINE first boot after that upgrade the retired file is the whole catalog
    // the install has: without a forward copy the pass degrades to `origin: 'none'` and zero
    // models are served until the network returns. So it is replayed, not merely noticed.
    writeCacheFile('catalog/opencode', {
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          sources: ['opencode'],
          models: [{ id: 'claude-x', name: 'Claude X', source: 'opencode' }],
        },
      ],
    });
    // An OLDER payload under the other stale name must lose: both exist on an install that
    // upgraded twice, and the newer era's file is the better catalog. Written raw because
    // `writeCacheFile` stamps `fetchedAt` with the current time.
    const cacheRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'omnicell-router');
    fs.writeFileSync(
      path.join(cacheRoot, 'catalog-v2-builtin.json'),
      JSON.stringify({ fetchedAt: Date.now() - 86400_000, data: { providers: [{ id: 'obsolete', name: 'Obsolete', sources: ['builtin'], models: [] }] } }),
      'utf8'
    );
    const repo = new CatalogRepository();
    repo.applyConfig({
      sources: [{ id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: 'http://127.0.0.1:9/api.json', enabled: true, priority: 10 }],
    });
    await repo.syncTick();
    const rec = await repo.getProvider('anthropic');
    expect(rec).toBeTruthy();
    expect(rec!.sources).toEqual([BUILTIN_SOURCE_ID]);
    expect(isCustomProvider(rec!)).toBe(false);
    // The copy is written ALREADY lifted — no retired spelling is re-emitted by a read path —
    // and the old name is gone once the successor is on disk.
    const copied = readCacheFile<{ providers: Array<{ sources: string[] }> }>(`catalog/${BUILTIN_SOURCE_ID}`);
    expect(copied?.data.providers[0].sources).toEqual([BUILTIN_SOURCE_ID]);
    expect(await repo.getProvider('obsolete')).toBeUndefined(); // the older payload lost
    expect(readCacheFile('catalog/opencode')).toBeNull();
    expect(readCacheFile('catalog-v2-builtin')).toBeNull();
    repo.stop();
  });

  it('never sweeps an orphan this build cannot serve', async () => {
    // A pre-restructure cache stored a BARE ARRAY, which `looksLikeParsed` rejects. Copying
    // that forward would create a successor this build cannot read, and the sweep keys on the
    // successor EXISTING — so the install's only file would be deleted for nothing. It must
    // survive the pass; the source simply degrades to a network refetch like any empty cache.
    const cacheRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'omnicell-router');
    // No `writeCacheFile` call precedes this, so the cache directory does not exist yet.
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.writeFileSync(
      path.join(cacheRoot, 'catalog-v2-builtin.json'),
      JSON.stringify({ fetchedAt: Date.now() - 86400_000, data: [] }),
      'utf8'
    );
    const repo = new CatalogRepository();
    repo.applyConfig({
      sources: [{ id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: 'http://127.0.0.1:9/api.json', enabled: true, priority: 10 }],
    });
    await repo.syncTick();
    expect(await repo.getProvider('anthropic')).toBeUndefined();
    expect(readCacheFile(`catalog/${BUILTIN_SOURCE_ID}`)).toBeNull();
    expect(fs.existsSync(path.join(cacheRoot, 'catalog-v2-builtin.json'))).toBe(true);
    repo.stop();
  });

  it('keeps the orphan when the successor cannot be read back', async () => {
    // The sweep gates on a successor that READS BACK, not on `existsSync`: an atomic write can
    // fail (Windows `rename` onto a locked or read-only target returns EPERM, and
    // `writeCacheFile` swallows it), and deleting the orphan after such a failure would cost
    // the install the only catalog it has. A directory at the successor name reproduces the
    // state deterministically: `existsSync` true, `readCacheFile` null, rename cannot land.
    const cacheRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'omnicell-router');
    writeCacheFile('catalog/opencode', {
      providers: [{ id: 'anthropic', name: 'Anthropic', sources: ['opencode'], models: [{ id: 'claude-x', name: 'Claude X', source: 'opencode' }] }],
    });
    fs.mkdirSync(path.join(cacheRoot, 'catalog', `${BUILTIN_SOURCE_ID}.json`), { recursive: true });
    const repo = new CatalogRepository();
    repo.applyConfig({
      sources: [{ id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: 'http://127.0.0.1:9/api.json', enabled: true, priority: 10 }],
    });
    await repo.syncTick();
    expect(readCacheFile('catalog/opencode')).toBeTruthy();
    repo.stop();
  });

  it('leaves the flat cache to a row that owns the retired builtin id', async () => {
    // `catalog-v2-builtin.json` is the pre-nested cache of a row id'd `builtin`. An operator
    // row with that id reads it as ITS stale name, so the baseline must not race it for the
    // payload — the ownership exclusion covers the flat name, not only nested ones.
    const cacheRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'omnicell-router');
    fs.mkdirSync(cacheRoot, { recursive: true });
    fs.writeFileSync(
      path.join(cacheRoot, 'catalog-v2-builtin.json'),
      JSON.stringify({ fetchedAt: Date.now() - 3600_000, data: { providers: [{ id: 'mirror', name: 'Mirror', sources: ['builtin'], models: [] }] } }),
      'utf8'
    );
    const repo = new CatalogRepository();
    repo.applyConfig({
      sources: [
        { id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: 'http://127.0.0.1:9/a.json', enabled: true, priority: 10 },
        { id: 'builtin', type: 'provider-catalog', url: 'http://127.0.0.1:9/b.json', enabled: true, priority: 20 },
      ],
    });
    await repo.syncTick();
    // The owner consumed it into its own cache name; the baseline never took it.
    expect(readCacheFile('catalog/builtin')?.data.providers[0].id).toBe('mirror');
    expect(readCacheFile('catalog/' + BUILTIN_SOURCE_ID)).toBeNull();
    expect(fs.existsSync(path.join(cacheRoot, 'catalog-v2-builtin.json'))).toBe(false);
    repo.stop();
  });

  it('retires the orphaned cache of a renamed baseline, never a live row', async () => {
    // The sweep only fires when the successor READS BACK (see the offline case above): an
    // install that has fetched nothing yet keeps the payload it has.
    const dead = (url: string) => ({
      id: BUILTIN_SOURCE_ID,
      type: 'provider-catalog' as const,
      url,
      enabled: true,
      priority: 10,
    });
    const payload = { providers: [{ id: 'anthropic', name: 'Anthropic', models: [] }] };
    writeCacheFile(`catalog/${BUILTIN_SOURCE_ID}`, payload); // fresh: the pass needs no network
    writeCacheFile('catalog/opencode', payload); // the previous build's nested name
    const repo = new CatalogRepository();
    repo.applyConfig({ sources: [dead('http://127.0.0.1:9/api.json')] });
    await repo.syncTick();
    expect(readCacheFile(`catalog/${BUILTIN_SOURCE_ID}`)).toBeTruthy();
    expect(readCacheFile('catalog/opencode')).toBeNull();
    repo.stop();

    // The same file is NOT garbage when a row owns the id: an operator mirror named after
    // a retired baseline keeps its offline fallback.
    writeCacheFile('catalog/opencode', payload);
    const mirror = new CatalogRepository();
    mirror.applyConfig({
      sources: [
        dead('http://127.0.0.1:9/api.json'),
        { id: 'opencode', type: 'provider-catalog', url: 'http://127.0.0.1:9/mine.json', enabled: true, priority: 30 },
      ],
    });
    await mirror.syncTick();
    expect(readCacheFile('catalog/opencode')).toBeTruthy();
    mirror.stop();
  });

  it('openrouter provider id is stable', () => {
    expect(OPENROUTER_PROVIDER_ID).toBe('openrouter');
  });

  it('reads the baseline through a replayed pre-rename cache', async () => {
    // The reachable shape, not a hypothetical: `syncRemote` still replays the flat
    // `catalog-v2-builtin` file, written when the baseline row was id `builtin`, and its
    // payload is stamped with that id. Unlifted, EVERY provider of the baseline reads as
    // uncovered — badged CUSTOM, pulled live-first instead of catalog-first, and refused
    // by the create guard as if it were a self-declared relay.
    writeCacheFile('catalog-v2-builtin', {
      providers: [
        {
          id: 'anthropic',
          name: 'Anthropic',
          sources: ['builtin'],
          models: [{ id: 'claude-x', name: 'Claude X', source: 'builtin' }],
        },
      ],
    });
    const repo = new CatalogRepository();
    // Dead origin: the replayed cache is the ONLY source of data for the pass.
    repo.applyConfig({
      sources: [
        { id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: 'http://127.0.0.1:9/api.json', enabled: true, priority: 10 },
      ],
    });
    await repo.syncTick();
    const rec = await repo.getProvider('anthropic');
    expect(rec).toBeTruthy();
    expect(rec!.sources).toEqual([BUILTIN_SOURCE_ID]);
    expect(isCustomProvider(rec!)).toBe(false);
    expect(rec!.models?.[0]?.source).toBe(BUILTIN_SOURCE_ID);
    // The flat file is migrated, not merely read: nothing in this build reads that name
    // again, so keeping it strands ~9 MB per upgraded install. The successor must exist
    // first — a payload is never dropped before its copy is on disk.
    expect(readCacheFile('catalog-v2-builtin')).toBeNull();
    expect(readCacheFile(`catalog/${BUILTIN_SOURCE_ID}`)).toBeTruthy();
    repo.stop();
  });

  it('resolveSources falls back to defaults with models.dev as the baseline (first)', () => {
    const defaults = resolveSources(undefined);
    // priority ascending; two rows only — the byte-identical models.opencode.ai
    // mirror is no default at all (it cross-checks nothing), and an operator's own
    // mirror is an ordinary row added under its own id
    expect(defaults.map((s) => s.id)).toEqual(['models-dev', 'openrouter']);
    expect(defaults[0].priority).toBeLessThan(defaults[1].priority);
    expect(defaults[0].url).toBe('https://models.dev/api.json'); // mandatory baseline

    // config override replaces the whole list; DISABLED entries are retained
    // (enabled=false) so the console can list and re-enable them. The mandatory
    // baseline is the one exception: only it seeds model ENTRIES, so a hand-edited
    // list that dropped it gets the default row re-injected (and forced on).
    const custom = resolveSources([
      { id: 'relay', type: 'openai-compatible', url: 'http://x/v1/models', priority: 10 },
      { id: 'off', type: 'model-list', url: 'https://y', enabled: false },
    ]);
    expect(custom.map((s) => s.id)).toEqual(['models-dev', 'relay', 'off']);
    expect(custom[0].url).toBe('https://models.dev/api.json');
    expect(custom.find((s) => s.id === 'off')?.enabled).toBe(false);

    // a present-but-disabled baseline row is switched back on; a user row KEEPING
    // the baseline id is honored verbatim (its own url and priority win)
    const kept = resolveSources([{ id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: 'https://mirror.test/api.json', enabled: false, priority: 5 }]);
    expect(kept).toHaveLength(1); // no second default row was injected
    expect(kept[0]).toMatchObject({ url: 'https://mirror.test/api.json', enabled: true, priority: 5 });

    // An id-only row is NOT the baseline: it cannot be dialed, and the unusable rows
    // are dropped BEFORE the baseline is looked for. Filtering afterwards would let a
    // blank `url` satisfy the id check, skip injection, and then vanish itself —
    // resolving to zero baseline sources (providers aggregate with no models).
    const broken = resolveSources([
      { id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: '', priority: 5 },
      { id: 'relay', type: 'openai-compatible', url: 'http://x/v1/models' },
    ]);
    expect(broken.map((s) => s.id)).toEqual(['models-dev', 'relay']);
    expect(broken[0].url).toBe('https://models.dev/api.json');
  });

  it('repoints a persisted retired baseline row at the read boundary, no migration', () => {
    // The shape an install saved under the PREVIOUS defaults: the opencode mirror
    // enabled as baseline + the disabled models-dev spare. The spare takes the
    // baseline role and the retired row is DROPPED — it fetches the same payload as
    // the canonical row, so keeping it (even off) leaves a dead row that the read
    // alias would switch back off on every restart anyway.
    const upgraded = resolveSources([
      { id: 'opencode', type: 'provider-catalog', url: 'https://models.opencode.ai/api.json', enabled: true, priority: 10 },
      { id: 'models-dev', type: 'provider-catalog', url: 'https://models.dev/api.json', enabled: false, priority: 20 },
      { id: 'openrouter', type: 'model-list', url: 'https://openrouter.ai/api/v1/models', enabled: true, priority: 30 },
    ]);
    // each surviving row keeps its configured priority; the retired row is gone
    expect(upgraded.map((s) => [s.id, s.enabled])).toEqual([
      ['models-dev', true],
      ['openrouter', true],
    ]);
    expect(upgraded.find((s) => s.id === 'models-dev')?.url).toBe('https://models.dev/api.json');

    // A config that only carries the retired default row: that row IS the
    // baseline, so it takes the new id + canonical url and keeps its priority
    // (no injected duplicate).
    const onlyRetired = resolveSources([
      { id: 'opencode', type: 'provider-catalog', url: 'https://models.opencode.ai/api.json', enabled: true, priority: 10 },
    ]);
    expect(onlyRetired.map((s) => s.id)).toEqual(['models-dev']);
    expect(onlyRetired[0].url).toBe('https://models.dev/api.json');

    // The pre-2026-10 spelling (`builtin`) resolves the same way — such a config
    // had NO baseline at all after the restructure, so it aggregated zero models.
    expect(resolveSources([{ id: 'builtin', type: 'provider-catalog', url: 'https://models.dev/api.json', priority: 10 }]).map((s) => s.id)).toEqual([
      'models-dev',
    ]);

    // Only the FIRST retired row claims the role; a later one is dropped, so the
    // baseline id can never be carried by two rows.
    const both = resolveSources([
      { id: 'builtin', type: 'provider-catalog', url: 'https://models.dev/api.json', priority: 10 },
      { id: 'opencode', type: 'provider-catalog', url: 'https://models.opencode.ai/api.json', priority: 20 },
    ]);
    expect(both.map((s) => [s.id, s.enabled])).toEqual([['models-dev', true]]);

    // A row the operator re-pointed at their own mirror keeps its id and stays an
    // ordinary source (the default baseline is then injected alongside it).
    const customMirror = resolveSources([
      { id: 'opencode', type: 'provider-catalog', url: 'https://mirror.corp/api.json', enabled: true, priority: 5 },
    ]);
    expect(customMirror.map((s) => s.id)).toEqual(['opencode', 'models-dev']);
    expect(customMirror[0].url).toBe('https://mirror.corp/api.json');
  });

  it('parseByType dispatches to the registered normalizer', () => {
    const providers = parseByType('provider-catalog', { anthropic: { name: 'Anthropic', models: {} } });
    expect(providers?.providers?.[0].id).toBe('anthropic');

    const models = parseByType('model-list', { data: [{ id: 'openai/gpt-4o', pricing: { prompt: '0.0000025' } }] });
    expect(models?.models?.[0].cost?.input).toBeCloseTo(2.5, 6);

    const oc = parseByType('openai-compatible', { data: [{ id: 'glm-5.3-flash', context_length: 200000 }] });
    expect(oc?.models?.[0].id).toBe('glm-5.3-flash');
    expect(oc?.models?.[0].limit?.context).toBe(200000);

    expect(parseByType('nope' as any, {})).toBeNull();
  });

  it('normalizeOpenAICompatible accepts bare /v1/models payloads', () => {
    const models = normalizeOpenAICompatible({
      object: 'list',
      data: [{ id: 'model-a' }, { id: 'model-b', name: 'Model B', max_model_len: 8192 }, {}],
    });
    expect(models.length).toBe(2);
    expect(models[1].limit?.context).toBe(8192);
  });

  it('normalizeMapped applies the declarative schema map (zero-code type plugin)', () => {
    const { normalizeMapped } = require('../../src/opencode/catalog/sources/registry.js');
    const map = {
      items: 'data.models',
      id: 'model_id',
      name: 'display_name',
      context: 'limits.ctx',
      output: 'limits.max_out',
      inputCost: 'pricing.in',
      outputCost: 'pricing.out',
      costScale: 1e6, // $/token → $/1M
      toolCall: 'supports.tools',
      reasoning: 'supports.reasoning',
      modalitiesInput: 'io.in',
      modalitiesOutput: 'io.out',
    };
    const raw = {
      data: {
        models: [
          {
            model_id: 'glm-5.3-flash',
            display_name: 'GLM 5.3 Flash',
            limits: { ctx: 200000, max_out: 64000 },
            pricing: { in: '0.00000015', out: 0.0000005 },
            supports: { tools: true, reasoning: false },
            io: { in: ['text'], out: ['text'] },
          },
          { no_id: true },
        ],
      },
    };
    const models = normalizeMapped(raw, map);
    expect(models.length).toBe(1);
    const m = models[0];
    expect(m.id).toBe('glm-5.3-flash');
    expect(m.name).toBe('GLM 5.3 Flash');
    expect(m.source).toBe('mapped');
    expect(m.limit).toEqual({ context: 200000, output: 64000 });
    expect(m.cost?.input).toBeCloseTo(0.15, 6); // 0.00000015 × 1e6
    expect(m.cost?.output).toBeCloseTo(0.5, 6);
    expect(m.tool_call).toBe(true);
    expect(m.reasoning).toBe(false);
    expect(m.modalities).toEqual({ input: ['text'], output: ['text'] });
  });

  it('logo proxy path allow-lists hosts and passes unknown URLs through', () => {
    const md = modelsDevLogoUrl('anthropic');
    expect(isAllowedLogoUrl(md)).toBe(true);
    expect(isAllowedLogoUrl('https://openrouter.ai/brand/v2/openrouter-glyph-light.svg')).toBe(true);
    expect(localLogoApiPath(md)).toBe(`/api/admin/catalog/logo?url=${encodeURIComponent(md)}`);
    expect(localLogoApiPath(undefined)).toBeUndefined();

    expect(isAllowedLogoUrl('https://evil.example/logo.svg')).toBe(false);
    expect(isAllowedLogoUrl('http://models.dev/logos/a.svg')).toBe(false); // https only
    expect(localLogoApiPath('https://evil.example/logo.svg')).toBe('https://evil.example/logo.svg');
  });

  it('serves logos from the disk cache without touching the network', async () => {
    const url = modelsDevLogoUrl('unit-test-logo');
    writeLogoCache(url, {
      fetchedAt: Date.now(), // fresh → no fetch attempted
      contentType: 'image/svg+xml',
      base64: Buffer.from('<svg/>').toString('base64'),
    });
    const out = await getLogoCached(url);
    expect(out?.contentType).toBe('image/svg+xml');
    expect(out?.body.toString('utf8')).toBe('<svg/>');

    // non-allow-listed URLs are rejected outright
    expect(await getLogoCached('https://evil.example/logo.svg')).toBeNull();
    expect(await getLogoCached(undefined)).toBeNull();
  });
});

describe('CatalogRepository source management', () => {
  // Unreachable URL that fails FAST (ECONNREFUSED) — no real network in tests.
  const DEAD_URL = 'http://127.0.0.1:9/v1/models';

  let tmpDir: string;
  let oldCacheHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-catalog-mgmt-'));
    oldCacheHome = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = tmpDir;
  });

  afterEach(() => {
    if (oldCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCacheHome;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('the custom badge is DERIVED from builtin-catalog coverage, never stored', () => {
    // ADR-0010 unification amendment: the tag is computed at aggregation time
    // (repository step 5 routes through this ONE predicate) and is never written
    // to any book. Both directions pinned — a self-declared relay is custom,
    // anything a builtin provider catalog covers is not, however it connected.
    expect(isCustomProvider({ sources: ['config'] })).toBe(true);
    expect(isCustomProvider({ sources: ['models-dev'] })).toBe(false);
    expect(isCustomProvider({ sources: ['config', 'models-dev', 'openrouter'] })).toBe(false);
    expect(isCustomProvider({ sources: [] })).toBe(true);
  });

  it('guards the mandatory baseline source (no removal, no disable)', async () => {
    const repo = new CatalogRepository();
    expect(() => repo.removeSource(BUILTIN_SOURCE_ID)).toThrow(/mandatory/);
    await expect(repo.setSourceEnabled(BUILTIN_SOURCE_ID, false)).rejects.toThrow(/mandatory/);
    await expect(
      repo.addSource({ id: BUILTIN_SOURCE_ID, type: 'provider-catalog', url: DEAD_URL })
    ).rejects.toThrow(/cannot be redefined/);
    // The retired default row's exact shape is refused at the WRITE boundary, since
    // the read alias drops it: an accepted add would create a source that vanishes
    // on the next restart. It is not in the defaults any more either.
    await expect(
      repo.addSource({ id: 'opencode', type: 'provider-catalog', url: 'https://models.opencode.ai/api.json' })
    ).rejects.toThrow(/retired baseline row/);
    expect(() => repo.removeSource('opencode')).toThrow(/not found/);
  });

  it('adds, lists, toggles and removes sources at runtime', async () => {
    const repo = new CatalogRepository();
    const view = await repo.addSource({
      id: 'Relay_List', // uppercase → normalized lowercase
      type: 'model-list',
      url: DEAD_URL,
      priority: 20,
    });
    expect(view.id).toBe('relay_list');
    expect(view.builtin).toBe(false);
    expect(view.enabled).toBe(true);
    expect(view.priority).toBe(20);
    expect(view.origin).toBe('none'); // dead URL → sync failed, error captured
    expect(view.lastError).toBeTruthy();
    expect(view.records).toBe(0);

    // listed with live state, priority-ascending (baseline 10 → relay_list 20 → openrouter 30)
    expect(repo.sourceStates().map((s) => s.id)).toEqual(['models-dev', 'relay_list', 'openrouter']);

    // validation errors
    await expect(
      repo.addSource({ id: 'relay_list', type: 'model-list', url: DEAD_URL })
    ).rejects.toThrow(/already exists/);
    await expect(repo.addSource({ id: 'x', type: 'model-list', url: DEAD_URL })).rejects.toThrow(/invalid source id/);
    await expect(repo.addSource({ id: 'ok', type: 'nope', url: DEAD_URL })).rejects.toThrow(/unknown source type/);
    await expect(repo.addSource({ id: 'ok', type: 'model-list', url: 'ftp://x' })).rejects.toThrow(/http\(s\)/);

    // disable → row retained with enabled=false; manual refresh stays allowed
    // (dead URL → 'none' again) — disabling only excludes the source from the
    // OCR aggregation, records stay viewable
    const off = await repo.setSourceEnabled('relay_list', false);
    expect(off.enabled).toBe(false);
    expect(repo.sourceStates().find((s) => s.id === 'relay_list')?.enabled).toBe(false);
    const refreshed = await repo.refreshSource('relay_list');
    expect(refreshed.enabled).toBe(false);
    expect(refreshed.origin).toBe('none');
    expect(refreshed.lastError).toBeTruthy();

    // re-enable → syncs again (dead URL, still 'none')
    const on = await repo.setSourceEnabled('relay_list', true);
    expect(on.enabled).toBe(true);

    // remove → row gone, builtin untouched
    repo.removeSource('relay_list');
    expect(repo.sourceStates().map((s) => s.id)).toEqual(['models-dev', 'openrouter']);
    expect(repo.removeSource.bind(repo, 'nope')).toThrow(/not found/);

    // runtime defs are exportable for config persistence
    expect(repo.configuredSources().map((s) => s.id)).toEqual(['models-dev', 'openrouter']);
    expect(repo.configuredSources()[0].url).toBe('https://models.dev/api.json');
  });

  it('an unchanged revalidation rebuilds nothing and rewrites no store', async () => {
    // Regression: the aggregation signature used to carry per-source `fetchedAt`,
    // which advances on EVERY pass — so a byte-stable catalog re-aggregated 300+
    // providers and rewrote a multi-MB catalog/ocr.json once a day by default (and
    // every 60 s on a short period), for a payload nobody had to re-read.
    let payload: Record<string, unknown> = {
      anthropic: { name: 'Anthropic', models: { 'claude-x': { limit: { context: 2000 } } } },
    };
    const server = Bun.serve({ port: 0, fetch: () => Response.json(payload) });
    try {
      const repo = new CatalogRepository();
      // The row OWNS the baseline id, so resolveSources injects no default row and
      // the pass stays on loopback — a test never dials the real origin.
      repo.applyConfig({
        sources: [
          {
            id: BUILTIN_SOURCE_ID,
            type: 'provider-catalog',
            url: `http://127.0.0.1:${server.port}/api.json`,
            enabled: true,
            priority: 10,
          },
        ],
      });

      await repo.refreshSource(BUILTIN_SOURCE_ID);
      const store1 = readOcrStore();
      expect(store1).toBeTruthy();

      // Same bytes → NOT rebuilt. `origin: 'network'` proves the pass did re-dial the
      // source, so this is content identity, not a skipped revalidation.
      await repo.refreshSource(BUILTIN_SOURCE_ID);
      expect(repo.sourceStates().find((s) => s.id === BUILTIN_SOURCE_ID)?.origin).toBe('network');
      const store2 = readOcrStore();
      expect(store2?.builtAt).toBe(store1?.builtAt);
      expect(store2?.sig).toBe(store1?.sig);

      // Changed content → the per-source digest drifts, so the signature moves, the
      // store is rewritten, and the served view follows the new records.
      payload = { anthropic: { name: 'Anthropic', models: { 'claude-y': { limit: { context: 4000 } } } } };
      await repo.refreshSource(BUILTIN_SOURCE_ID);
      const store3 = readOcrStore();
      expect(store3?.sig).not.toBe(store1?.sig);
      expect(store3?.providers.find((p) => p.id === 'anthropic')?.models?.[0]?.id).toBe('claude-y');
      repo.stop();
    } finally {
      server.stop(true);
    }
  });

  it('schedules a degraded pass in the retry window, a clean pass on the period', async () => {
    // The scheduler is a self-chaining timeout precisely so the delay can differ per
    // pass: one blip must not age the catalog for a whole period, and a retry must
    // never OUTLIVE a short period the operator configured.
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ anthropic: { name: 'Anthropic', models: { 'claude-x': {} } } }),
    });
    // `isDegraded` has no baseline exemption — a baseline on stale cache degrades the
    // pass too — so the failing row here is deliberately the extension source: the
    // baseline is a live loopback, which also keeps `resolveSources` from injecting the
    // default row, so no pass ever dials the real origin.
    const LIVE = `http://127.0.0.1:${server.port}/api.json`;
    const baseline = () => ({
      id: BUILTIN_SOURCE_ID,
      type: 'provider-catalog' as const,
      url: LIVE,
      enabled: true,
      priority: 10,
    });
    const dead = () => ({
      id: 'probe',
      type: 'provider-catalog' as const,
      url: 'http://127.0.0.1:9/api.json',
      enabled: true,
      priority: 50,
    });
    try {
      const healthy = new CatalogRepository();
      healthy.applyConfig({ sources: [baseline()] });
      expect(await healthy.syncTick()).toBe('healthy');
      const period = healthy.nextSyncAt - Date.now();
      expect(period).toBeGreaterThan(DEFAULT_CATALOG_SYNC_INTERVAL_MS - 5_000);
      expect(period).toBeLessThanOrEqual(DEFAULT_CATALOG_SYNC_INTERVAL_MS);

      // dead origin, no per-source cache (XDG_CACHE_HOME is this file's tmp dir) →
      // the source ends on 'none' with a lastError
      const degraded = new CatalogRepository();
      degraded.applyConfig({ sources: [baseline(), dead()] });
      expect(await degraded.syncTick()).toBe('degraded');
      const retry = degraded.nextSyncAt - Date.now();
      expect(retry).toBeGreaterThan(CATALOG_SYNC_RETRY_MS - 5_000);
      expect(retry).toBeLessThanOrEqual(CATALOG_SYNC_RETRY_MS);

      const fast = new CatalogRepository();
      fast.applyConfig({ sources: [baseline(), dead()], syncIntervalMs: CATALOG_SYNC_INTERVAL_MIN_MS });
      expect(await fast.syncTick()).toBe('degraded');
      expect(fast.nextSyncAt - Date.now()).toBeLessThanOrEqual(CATALOG_SYNC_INTERVAL_MIN_MS);

      // The floor also holds on the CONFIG path, not just the console route: a
      // hand-edited sub-minute period is a typo, and the same value is the per-source
      // freshness window, so an unclamped one re-dials every source every few seconds.
      const typo = new CatalogRepository();
      typo.applyConfig({ sources: [baseline()], syncIntervalMs: 5_000 });
      expect(typo.syncInterval).toBe(CATALOG_SYNC_INTERVAL_MIN_MS);
      // `stop()` is a hard stop: a pass that finishes after it must not schedule a
      // successor (the ladder would resurrect a stopped repository).
      typo.stop();
      expect(await typo.syncTick()).toBe('healthy');
      expect(typo.nextSyncAt).toBe(0);

      // The same latch has to hold for the OTHER scheduling callers, which reach it from a
      // different direction: a hot interval change against a torn-down repository (stop()
      // leaves `started` true, so the `if (this.started)` test alone would re-arm it).
      typo.setSyncInterval(CATALOG_SYNC_INTERVAL_MIN_MS);
      expect(typo.nextSyncAt).toBe(0);

      // …and the boot pass, which schedules only AFTER its network await: a `stop()` that
      // lands mid-pass must win over the schedule that follows it, or a shut-down repository
      // keeps dialing every source for the life of the process.
      const raced = new CatalogRepository();
      raced.applyConfig({ sources: [baseline()] });
      const realFetch = globalThis.fetch;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
        await gate;
        return realFetch(...(args as [never, never]));
      }) as typeof fetch;
      try {
        const boot = raced.start();
        raced.stop();
        release();
        await boot;
        expect(raced.nextSyncAt).toBe(0);
      } finally {
        globalThis.fetch = realFetch;
        raced.stop();
      }

      // a degraded pass leaves the ladder scheduled, and the same repo recovers once the
      // origin answers again (a failed pass must never be the last one)
      degraded.applyConfig({ sources: [baseline()] });
      expect(await degraded.syncTick()).toBe('healthy');

      for (const r of [healthy, degraded, fast]) r.stop();
      expect(healthy.nextSyncAt).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  it('refuses an auto-sync period below the floor', () => {
    // A pass dials every enabled source and the baseline payload is multi-MB, so the
    // floor is enforced in the repository, not only by the console preset list.
    const repo = new CatalogRepository();
    expect(() => repo.setSyncInterval(1_000)).toThrow(String(CATALOG_SYNC_INTERVAL_MIN_MS));
    expect(() => repo.setSyncInterval(Number.NaN)).toThrow();
    expect(() => repo.setSyncInterval(CATALOG_SYNC_INTERVAL_MIN_MS)).not.toThrow();
    expect(repo.syncInterval).toBe(CATALOG_SYNC_INTERVAL_MIN_MS);
    repo.stop();
  });

  it('disabled sources stay refreshable + viewable but never enter the OCR aggregation', async () => {
    // Loopback mock source (loopback is never proxied) + hermetic user-config dirs
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ data: [{ id: 'peek-vendor/peek-model', pricing: { prompt: '0.000001' } }] }),
    });
    const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-catalog-cfg-'));
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-catalog-data-'));
    const oldCfg = process.env.XDG_CONFIG_HOME;
    const oldData = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = tmpCfg;
    process.env.XDG_DATA_HOME = tmpData;
    try {
      const repo = new CatalogRepository();
      await repo.addSource({
        id: 'peek',
        type: 'model-list',
        url: `http://127.0.0.1:${server.port}/v1/models`,
        priority: 40,
      });

      // enabled → the first-party record for the source exists in the aggregation
      expect((await repo.list()).find((p) => p.id === 'peek')).toBeTruthy();

      // disable → record GONE from the aggregation, payload retained for the viewer
      await repo.setSourceEnabled('peek', false);
      expect((await repo.list()).find((p) => p.id === 'peek')).toBeFalsy();
      expect(repo.sourceStates().find((s) => s.id === 'peek')?.records).toBe(1);
      expect(repo.sourceData('peek').models?.[0]?.id).toBe('peek-vendor/peek-model');

      // manual refresh on a disabled source is allowed (cache/view only)
      const refreshed = await repo.refreshSource('peek');
      expect(refreshed.enabled).toBe(false);
      expect(refreshed.origin).toBe('network');
      expect(repo.sourceData('peek').models?.length).toBe(1);
      expect((await repo.list()).find((p) => p.id === 'peek')).toBeFalsy();
    } finally {
      server.stop(true);
      if (oldCfg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = oldCfg;
      if (oldData === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = oldData;
      try {
        fs.rmSync(tmpCfg, { recursive: true, force: true });
        fs.rmSync(tmpData, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('bound-store credentials mark the provider connected in the aggregation', async () => {
    // A provider with no auth.json entry and no inline defs key reads
    // disconnected from the sourced layers alone — the credential store is the
    // single truth, so its credential presence must flip the flag (and its
    // file mtime must drift the aggregation signature, or the rebuild never
    // happens until restart).
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json({ data: [{ id: 'peek-vendor/peek-model', pricing: { prompt: '0.000001' } }] }),
    });
    const tmpCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-catalog-cfg-'));
    const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-catalog-data-'));
    const oldCfg = process.env.XDG_CONFIG_HOME;
    const oldData = process.env.XDG_DATA_HOME;
    const oldOcrHome = process.env.OCR_HOME;
    const credHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-catalog-cred-'));
    process.env.XDG_CONFIG_HOME = tmpCfg;
    process.env.XDG_DATA_HOME = tmpData;
    process.env.OCR_HOME = credHome; // ocrCredentialsFile() resolves at call time
    const seed = (providers: Record<string, unknown>) => {
      fs.writeFileSync(
        ocrCredentialsFile(),
        JSON.stringify({ version: 1, providers })
      );
    };
    try {
      // The binding is PROCESS-STICKY and earlier tests in this file already
      // bound a store (aggregate step 4b calls getCredentialStore) against
      // THEIR env — rebind onto this test's sandbox before anything lists.
      resetCredentialStoreForTests(resolveDefaultPaths());
      const repo = new CatalogRepository();
      await repo.addSource({ id: 'peek', type: 'model-list', url: `http://127.0.0.1:${server.port}/v1/models`, priority: 40 });

      // No credential anywhere → sourced layers alone → disconnected
      expect((await repo.list()).find((p) => p.id === 'peek')?.connected).toBe(false);

      // A store credential for the provider → connected, without any other change
      await Bun.sleep(2); // file mtime drives the signature — never write twice in one tick
      seed({ peek: [{ credentialId: 'c1', label: 'k', key: 'sk-test', timeCreated: 1, timeUpdated: 1, active: true }] });
      expect((await repo.list()).find((p) => p.id === 'peek')?.connected).toBe(true);

      // Credential removed → the same drift path restores the sourced flag
      await Bun.sleep(2);
      seed({});
      expect((await repo.list()).find((p) => p.id === 'peek')?.connected).toBe(false);
    } finally {
      server.stop(true);
      // Leave no sticky binding pointed at the deleted sandbox — later tests
      // (auto-pull describe) bind their own world.
      resetCredentialStoreForTests();
      if (oldCfg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = oldCfg;
      if (oldData === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = oldData;
      if (oldOcrHome === undefined) delete process.env.OCR_HOME;
      else process.env.OCR_HOME = oldOcrHome;
      try {
        fs.rmSync(tmpCfg, { recursive: true, force: true });
        fs.rmSync(tmpData, { recursive: true, force: true });
        fs.rmSync(credHome, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });
});

describe('auto-pull sweep end-to-end (regression: TDZ in Phase-1)', () => {
  // Regression for autoPullProviderModels(): Phase-1 used getProviderNodeById
  // before its late destructuring (ReferenceError swallowed by autoPullSafely's
  // catch — the sweep silently did nothing). The provider below points at an
  // unreachable baseURL so the live-fetch branch fails FAST (ECONNREFUSED),
  // exercising Phase-1 without any real network or catalog aggregation.
  let tmpDir: string;
  let oldConfigHome: string | undefined;
  let oldDataHome: string | undefined;
  let oldOcrHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-autopull-'));
    oldConfigHome = process.env.XDG_CONFIG_HOME;
    oldDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
    process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
    oldOcrHome = process.env.OCR_HOME;
    process.env.OCR_HOME = path.join(tmpDir, 'home');
    writeProviderDefs({
      'home-lab': {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'sk-test' },
      },
    });
    // Opt-in declaration: the sweep only pulls providers with a pattern —
    // '*' keeps the live-fetch regression path attemptable.
    saveConfig({ catalog: { autoPullPatterns: { 'home-lab': '*' } } });
  });

  afterEach(() => {
    if (oldConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldConfigHome;
    if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = oldDataHome;
    if (oldOcrHome === undefined) delete process.env.OCR_HOME;
    else process.env.OCR_HOME = oldOcrHome;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('sweeps every provider without throwing and records the per-provider failure', async () => {
    const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
    // Pre-fix this rejected with `Cannot access 'getProviderNodeById' before initialization`.
    const entries = await autoPullProviderModels();
    expect(Array.isArray(entries)).toBe(true);
    expect(entries).toHaveLength(1);
    expect(entries[0].providerId).toBe('home-lab');
    expect(entries[0].mode).toBe('live');
    expect(entries[0].pulled).toBe(0);
    expect(entries[0].error).toBeDefined();
  });

  it('skips providers without a declared autoPullPatterns entry (opt-in sweep)', async () => {
    const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
    saveConfig({ catalog: { autoPullPatterns: {} } });
    const entries = await autoPullProviderModels();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({ providerId: 'home-lab', mode: 'skipped', pulled: 0 });
  });

  it('bounds the live pull by the declared pattern and writes only matches (ADD-ONLY)', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          data: [{ id: 'alpha-one' }, { id: 'alpha-two' }, { id: 'beta-one' }],
        }),
    });
    try {
      writeProviderDefs({
        'home-lab': {
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'sk-test' },
        },
      });
      saveConfig({ catalog: { autoPullPatterns: { 'home-lab': 'alpha-*' } } });
      const { autoPullProviderModels } = await import('../../src/opencode/catalog/auto-pull.js');
      const entries = await autoPullProviderModels();
      expect(entries).toHaveLength(1);
      // The pattern filtered in Phase-1 — `skipped` counts only matched-but-existing ids.
      expect(entries[0]).toMatchObject({ providerId: 'home-lab', mode: 'live', pulled: 2, skipped: 0 });
      const { getProviderModelDefs } = await import('../../src/opencode/user-config.js');
      expect(Object.keys(getProviderModelDefs('home-lab') ?? {}).sort()).toEqual(['alpha-one', 'alpha-two']);
    } finally {
      server.stop(true);
    }
  });

  it('catalogFactsSignature covers metadata facts beyond ids and price/context', () => {
    const base = () => [{
      id: 'provider-a',
      name: 'Provider A',
      api: 'https://provider-a.example/v1',
      baseURL: 'https://provider-a.example/v1',
      protocols: ['openai-chat'],
      models: [{
        id: 'model-a',
        name: 'Model A',
        cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 0.2 },
        limit: { context: 128000, input: 64000, output: 8192 },
        tool_call: true,
        status: 'active',
        reasoning: true,
        reasoningDisableable: false,
        reasoningOptions: ['low', 'high'],
        defaultEffort: 'low',
        type: 'llm',
        disabled: false,
        attachment: false,
        temperature: true,
        modalities: { input: ['text'], output: ['text'] },
        structured_output: true,
        interleaved: { field: 'reasoning_content' },
        protocols: ['openai-chat'],
        variants: [],
      }],
    }] as any;
    const baseSig = catalogFactsSignature(base());
    const mutations: Array<(model: Record<string, any>) => void> = [
      (m) => { m.name = 'Model A renamed'; },
      (m) => { m.limit.output = 16384; },
      (m) => { m.limit.input = 32000; },
      (m) => { m.attachment = true; },
      (m) => { m.modalities = { input: ['text', 'image'], output: ['text'] }; },
      (m) => { m.reasoningOptions = ['low']; },
      (m) => { m.reasoningDisableable = true; },
      (m) => { m.cost.cache_read = 0.5; },
      (m) => { m.cost.cache_write = 0.5; },
      (m) => { m.defaultEffort = 'high'; },
      (m) => { m.structured_output = false; },
      (m) => { m.protocols = ['anthropic-messages']; },
      (m) => { m.interleaved = { field: 'reasoning' }; },
      (m) => { m.disabled = true; },
      (m) => { m.temperature = false; },
      (m) => { m.type = 'embedding'; },
    ];
    for (const mutate of mutations) {
      const providers = base();
      mutate(providers[0].models[0]);
      expect(catalogFactsSignature(providers)).not.toBe(baseSig);
    }
    const providerMutations: Array<(provider: Record<string, any>) => void> = [
      (p) => { p.api = 'https://other.example/v1'; },
      (p) => { p.baseURL = 'https://other.example/v1'; },
      (p) => { p.protocols = ['anthropic-messages']; },
    ];
    for (const mutate of providerMutations) {
      const providers = base();
      mutate(providers[0]);
      expect(catalogFactsSignature(providers)).not.toBe(baseSig);
    }
  });

  it('inheritCatalogModelFacts fills only missing facts and pruneEmptyCatalogFacts drops empty ledgers', () => {
    const target: CatalogModel = {
      id: 'm',
      cost: { input: 3 },
      limit: { input: 64000 },
      modalities: { input: ['text'] },
      tool_call: false,
      variants: [{ id: 'own', settings: { reasoningEffort: 'low' } }],
    };
    const hit: CatalogModel = {
      id: 'm',
      name: 'Hit Name',
      status: 'active',
      type: 'llm',
      cost: { input: 1, output: 2, cache_read: 0.5, cache_write: 1 },
      limit: { context: 128000, input: 999, output: 8192 },
      modalities: { input: ['text', 'image'], output: ['text'] },
      tool_call: true,
      reasoning: true,
      reasoningDisableable: false,
      reasoningOptions: [{ type: 'effort', values: ['low', 'high'] }],
      defaultEffort: 'high',
      attachment: true,
      temperature: false,
      structured_output: true,
      interleaved: { field: 'reasoning_content' },
      variants: [{ id: 'hit', settings: { reasoningEffort: 'high' } }],
    };
    inheritCatalogModelFacts(target, hit);
    expect(target.name).toBe('Hit Name');
    expect(target.cost).toEqual({ input: 3, output: 2, cache_read: 0.5, cache_write: 1 });
    expect(target.limit).toEqual({ context: 128000, input: 64000, output: 8192 });
    expect(target.modalities).toEqual({ input: ['text'], output: ['text'] });
    expect(target.tool_call).toBe(false);
    expect(target.reasoning).toBe(true);
    expect(target.reasoningDisableable).toBe(false);
    expect(target.reasoningOptions).toEqual([{ type: 'effort', values: ['low', 'high'] }]);
    expect(target.defaultEffort).toBe('high');
    expect(target.attachment).toBe(true);
    expect(target.temperature).toBe(false);
    expect(target.structured_output).toBe(true);
    expect(target.interleaved).toEqual({ field: 'reasoning_content' });
    expect(target.status).toBe('active');
    expect(target.type).toBe('llm');
    expect(target.variants).toEqual([{ id: 'own', settings: { reasoningEffort: 'low' } }]);
    // Arrays/objects copied, never aliased to the catalog hit.
    expect(target.reasoningOptions).not.toBe(hit.reasoningOptions);
    expect(target.reasoningOptions![0]).not.toBe(hit.reasoningOptions![0]);
    expect(target.interleaved).not.toBe(hit.interleaved);
    expect(target.modalities!.output).not.toBe(hit.modalities!.output);

    const empty: CatalogModel = { id: 'e', cost: {}, limit: { input: undefined, context: undefined, output: undefined } };
    pruneEmptyCatalogFacts(empty);
    expect(empty.cost).toBeUndefined();
    expect(empty.limit).toBeUndefined();
    const inputOnly: CatalogModel = { id: 'i', limit: { input: 1000 } };
    pruneEmptyCatalogFacts(inputOnly);
    expect(inputOnly.limit).toEqual({ input: 1000 });
  });

  it('explicit ids narrow the live pull below the pattern (console pull-preview selection)', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          data: [{ id: 'alpha-one' }, { id: 'alpha-two' }, { id: 'beta-one' }],
        }),
    });
    try {
      writeProviderDefs({
        'home-lab': {
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'sk-test' },
        },
      });
      const { autoPullProvider } = await import('../../src/opencode/catalog/auto-pull.js');
      const res = await autoPullProvider('home-lab', { ids: ['alpha-two', 'ghost-one'] });
      expect(res.httpStatus).toBe(200);
      // ids ∩ upstream = alpha-two; 'ghost-one' simply matches nothing. No
      // pattern given → the whole upstream list is the candidate pool.
      expect(res.body).toMatchObject({ status: 'ok', live: true, matched: 1, pulled: 1, skipped: 0 });
      const { getProviderModelDefs } = await import('../../src/opencode/user-config.js');
      expect(Object.keys(getProviderModelDefs('home-lab') ?? {})).toEqual(['alpha-two']);
    } finally {
      server.stop(true);
    }
  });
});
