/**
 * Config schema evolution tests (ADR-0016).
 *
 * The v0 fixture is FROZEN: it is a byte-stable anchor of the legacy flat
 * layout. When a future schema version v2 ships, these tests gain new cases —
 * the v0 fixture and its expectations are NEVER edited (the chain
 * v0→v1→v2 must keep transforming it identically or the release breaks).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parse } from 'yaml';
import {
  migrateConfig,
  toRuntimeConfig,
  toDiskConfig,
  toRuntimePath,
  SCHEMA_VERSION,
  type DiskConfig,
} from '../../src/config/schema.js';
import type { RouterConfig } from '../../src/config/types.js';

const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const V0_FLAT_YAML = readFileSync(path.join(FIXTURES_DIR, 'config-v0.yaml'), 'utf8');

describe('config schema evolution (ADR-0016)', () => {
  it('migrates the frozen v0 fixture to v1: grouped, versioned, master key dropped', () => {
    const { disk, fromVersion, warnings, tooNew } = migrateConfig(parse(V0_FLAT_YAML));
    assert.equal(tooNew, false);
    assert.equal(fromVersion, 0);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);

    // Groups exist; the flat legacy keys are gone from disk.
    const d = disk as Record<string, unknown>;
    for (const group of ['client', 'protocol', 'routing', 'upstream', 'resilience', 'ops']) {
      assert.ok(d[group] && typeof d[group] === 'object', `group ${group} materialized`);
    }
    for (const legacy of ['port', 'host', 'webAuth', 'apiKeys', 'tiers', 'fallback', 'adminApiKey', 'clientProfileMemory', 'circuitBreaker', 'catalog']) {
      assert.equal(legacy in d, false, `flat key ${legacy} must not survive on disk`);
    }

    // Renames landed.
    const routing = d.routing as Record<string, unknown>;
    assert.equal(routing.strategy, 'cost'); // was flat `routing.mode`
    assert.ok('profileMemory' in routing); // was flat `clientProfileMemory`
    const retry = (d.resilience as Record<string, unknown>).retry as Record<string, unknown>;
    assert.deepEqual(retry.escalation, { enabled: true, maxRetries: 2, escalateTier: 'pro', injectErrorContext: false }); // was flat `fallback`
    assert.equal('adminApiKey' in d, false);

    // One warning per announced change, master-key notice included.
    assert.ok(warnings.some((w) => w.includes('adminApiKey')));
    assert.ok(warnings.some((w) => w.includes('routing.strategy')));
  });

  it('expanded v1 runtime view preserves every v0 value', () => {
    const { disk } = migrateConfig(parse(V0_FLAT_YAML));
    const flat = toRuntimeConfig(disk) as unknown as RouterConfig;

    assert.equal(flat.port, 4000);
    assert.equal(flat.host, '127.0.0.1');
    assert.deepEqual(flat.webAuth, { enabled: true, username: 'admin', passwordHash: 'scrypt$aa$bb' });
    assert.equal(flat.apiKeys?.[0].key, 'sk-ocr-key-1');
    assert.equal(flat.rateLimit?.inboundGraceMs, 1200);
    assert.equal(flat.routing?.mode, 'cost');
    assert.deepEqual(flat.tiers?.exclude, ['blocked/*']);
    assert.equal(flat.judge?.enabled, true);
    assert.equal(flat.session?.strategy, 'sticky');
    assert.equal(flat.routeEntries?.maxEntries, 900);
    assert.equal(flat.systemone?.defaultModel, 'openai/gpt-4o-mini');
    assert.equal('responses' in flat, false);
    assert.equal(flat.combos?.[0].id, 'daily-driver');
    // The model-profile bookkeeping (`profile`/`bindings`) is stripped by the
    // v1→v2 step — the entry keeps only the live form-memory fields.
    assert.deepEqual(flat.clientProfileMemory, { Cursor: {} });
    assert.deepEqual(flat.fallback, { enabled: true, maxRetries: 2, escalateTier: 'pro', injectErrorContext: false });
    assert.equal(flat.proxy?.url, 'http://127.0.0.1:7890');
    assert.deepEqual(flat.credentials?.anthropic, [{ keyHashPrefix: 'abcdef123456' }]);
    // The v1 `enabled:false` flag is rewritten by the v2→v3 step into the
    // provider-transport axis; the retired key never survives on disk.
    assert.deepEqual(flat.streaming, { upstream: { mode: 'buffered' } });
    assert.equal(flat.compression?.rtk?.enabled, true);
    assert.equal(flat.circuitBreaker?.failureThreshold, 5);
    assert.equal(flat.retry?.inplace?.maxAttempts, 2);
    // v26 retires `retry.failover.maxAttempts` (window-based failover): the
    // migrated view no longer carries it.
    assert.equal('maxAttempts' in (flat.retry?.failover ?? {}), false);
    assert.equal(flat.requestCapture?.enabled, true);
    assert.equal(flat.tracePersist?.retentionDays, 14);
    assert.equal(flat.catalog?.syncIntervalMs, 43200000);
    assert.equal(flat.quota?.intervalMs, 30000);
    assert.equal(flat.opencode?.url, 'http://127.0.0.1:4096');
    assert.equal(flat.defaultModels?.translation, 'plus');
  });

  it('a file targeting a newer schema refuses to load (fail-safe, "upgrade OCR")', () => {
    const { tooNew, fromVersion } = migrateConfig({ schemaVersion: SCHEMA_VERSION + 1, client: {} });
    assert.equal(tooNew, true);
    assert.equal(fromVersion, SCHEMA_VERSION + 1);
  });

  it('removes the v17 Responses persistence opt-out and keeps System One', () => {
    const systemone = { defaultModel: 'openai/gpt-4o-mini' };
    const { disk } = migrateConfig({ schemaVersion: 17, protocol: { responses: { persist: false }, systemone } });
    assert.deepEqual(disk.protocol, { systemone });
  });

  it('round-trip: toDiskConfig ∘ toRuntimeConfig is the identity on the migrated v1 view', () => {
    const { disk } = migrateConfig(parse(V0_FLAT_YAML));
    const flat = toRuntimeConfig(disk) as unknown as RouterConfig;
    const redisk = { schemaVersion: SCHEMA_VERSION, ...toDiskConfig(flat) };
    assert.deepEqual(redisk, disk);
  });

  it('an unknown/junk v0 file migrates to a minimal valid v1 skeleton', () => {
    const { disk, warnings, tooNew } = migrateConfig({ garbage: [1, 2], adminApiKey: 'x' });
    assert.equal(tooNew, false);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    assert.ok(warnings.length > 0);
    // The legacy master key is RENAMED and survives under client.adminKey;
    // every other unmapped key never re-persists. `upstream` is the one
    // section a migration MATERIALISES (v18→v19 writes the shipped
    // clientIdentity defaults, because the runtime has no fallback), and
    // v21→v22 materialises the auto membership shells under routing.tiers.
    assert.deepEqual(Object.keys(disk).sort(), ['client', 'routing', 'schemaVersion', 'upstream']);
    assert.equal((disk as Record<string, Record<string, string>>).client.adminKey, 'x');
    assert.deepEqual((disk as Record<string, Record<string, unknown>>).routing.tiers, {
      lite: { membershipMode: 'auto' },
      plus: { membershipMode: 'auto' },
      pro: { membershipMode: 'auto' },
      ultra: { membershipMode: 'auto' },
    });
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    assert.deepEqual(upstream.clientIdentity, { stripRequestHeaders: ['x-anthropic-*'], appendRequestHeaders: [] });
  });

  it('toRuntimePath translates disk field paths to runtime comment keys', () => {
    assert.equal(toRuntimePath('client.port'), 'port');
    assert.equal(toRuntimePath('client.adminKey'), 'adminKey');
    assert.equal(toRuntimePath('routing.strategy'), 'routing.mode');
    assert.equal(toRuntimePath('routing.tiers.lite.members'), 'tiers.lite.members');
    assert.equal(toRuntimePath('resilience.retry.escalation.maxRetries'), 'fallback.maxRetries');
    assert.equal(toRuntimePath('resilience.retry.inplace.backoffMs'), 'retry.inplace.backoffMs');
    assert.equal(toRuntimePath('resilience.circuitBreaker.shadow'), 'circuitBreaker.shadow');
    assert.equal(toRuntimePath('ops.catalog.autoPullPatterns.openai'), 'catalog.autoPullPatterns.openai');
    assert.equal(toRuntimePath('schemaVersion'), '');
  });

  it('v1 → v2: the model-profile section and its bookkeeping vanish (ADR-0031)', () => {
    const v1 = {
      schemaVersion: 1,
      routing: {
        strategy: 'cost',
        modelProfiles: [{ id: 'deep', slots: { flash: 'lite' } }],
        profileMemory: {
          pi: { profile: 'deep', bindings: { runner: 'flash' }, agentModels: { runner: 'lite' }, apiKeyId: 'key-1' },
          omp: { profile: '', bindings: {}, models: { main: 'auto' } },
        },
      },
    };
    const { disk, fromVersion, warnings } = migrateConfig(v1);
    assert.equal(fromVersion, 1);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    const routing = (disk as Record<string, Record<string, unknown>>).routing;
    assert.equal('modelProfiles' in routing, false, 'the retired section must not survive on disk');
    assert.deepEqual(routing.profileMemory, {
      pi: { agentModels: { runner: 'lite' }, apiKeyId: 'key-1' },
      omp: { models: { main: 'auto' } },
    });
    // The layout drops the move row, so the key can never re-persist.
    assert.equal(toRuntimePath('routing.modelProfiles'), 'routing.modelProfiles');
    assert.ok(warnings.some((w) => w.includes('model-profile')));
  });

  it('v2 → v3: the single streaming flag becomes two axes, exactly preserving behavior', () => {
    const { disk, fromVersion, warnings } = migrateConfig({
      schemaVersion: 2,
      upstream: { streaming: { enabled: false }, proxy: { url: 'http://127.0.0.1:7890' } },
    });
    assert.equal(fromVersion, 2);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    const streaming = upstream.streaming as Record<string, unknown>;
    assert.equal('enabled' in streaming, false, 'the retired flag must not survive on disk');
    assert.deepEqual(streaming.upstream, { mode: 'buffered' });
    assert.deepEqual(upstream.proxy, {
      url: 'http://127.0.0.1:7890',
      mihomo: { dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'] } },
    });

    // `enabled: true` meant the v3 defaults — nothing is written for it.
    const enabled = migrateConfig({ schemaVersion: 2, upstream: { streaming: { enabled: true } } }).disk as Record<
      string,
      Record<string, unknown>
    >;
    assert.deepEqual(enabled.upstream.streaming, {});

    // Newer intent at the new path wins over the legacy flag.
    const both = migrateConfig({
      schemaVersion: 2,
      upstream: { streaming: { enabled: false, upstream: { mode: 'follow' } } },
    }).disk as Record<string, Record<string, unknown>>;
    assert.deepEqual((both.upstream.streaming as Record<string, unknown>).upstream, { mode: 'follow' });
    assert.ok(warnings.some((w) => w.includes('streaming.client.mode')));
  });

  it('v3 → v4: the form-memory "none" spelling becomes "default", nothing else moves', () => {
    const { disk, fromVersion, warnings } = migrateConfig({
      schemaVersion: 3,
      routing: {
        profileMemory: {
          opencode: { modelMode: 'none', extraModels: ['gpt-5'], virtualModels: [] },
          pi: { modelMode: 'custom', models: { main: 'auto' } },
          grok: { modelMode: 'follow' },
        },
      },
    });
    assert.equal(fromVersion, 3);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    const memory = (disk as Record<string, Record<string, Record<string, Record<string, unknown>>>>).routing.profileMemory;
    assert.equal(memory.opencode.modelMode, 'default');
    // Sibling snapshot fields are untouched — only the enum spelling moved.
    assert.deepEqual(memory.opencode.extraModels, ['gpt-5']);
    assert.deepEqual(memory.opencode.virtualModels, []);
    assert.equal(memory.pi.modelMode, 'custom');
    assert.deepEqual(memory.pi.models, { main: 'auto' });
    assert.equal(memory.grok.modelMode, 'follow');
    assert.ok(warnings.some((w) => w.includes('modelMode')));

    // Unknown spellings are left to loadConfig's cleaners, never rewritten.
    const weird = migrateConfig({
      schemaVersion: 3,
      routing: { profileMemory: { opencode: { modelMode: 'weird' } } },
    }).disk as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
    assert.equal(weird.routing.profileMemory.opencode.modelMode, 'weird');

    // An absent memory tree is never created by the step.
    const empty = migrateConfig({ schemaVersion: 3, client: { port: 4700 } }).disk as Record<string, Record<string, unknown>>;
    assert.equal('profileMemory' in ((empty.routing ?? {}) as Record<string, unknown>), false);
  });

  it('v6 → v7: both weighted selection values become "weighted_round_robin", nothing else moves', () => {
    const { disk, fromVersion, warnings } = migrateConfig({
      schemaVersion: 6,
      routing: {
        tiers: {
          exclude: ['blocked/*'],
          plus: { selection: 'weighted', members: [{ pattern: 'p/a', weight: 3 }] },
          pro: { selection: 'round_robin', members: [] },
          ultra: { selection: 'priority', members: [] },
          lite: { members: [] },
        },
        combos: [
          { id: 'c1', selection: 'weighted', models: [{ id: 'p/a', weight: 3 }] },
          { id: 'c2', selection: 'priority', models: ['p/a'] },
        ],
      },
    });
    assert.equal(fromVersion, 6);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    const routing = (disk as Record<string, Record<string, unknown>>).routing;
    const tiers = routing.tiers as Record<string, unknown>;
    const plus = tiers.plus as Record<string, unknown>;
    assert.equal(plus.selection, 'weighted_round_robin');
    // Sibling fields are untouched — only the enum spelling moved.
    assert.deepEqual(plus.members, [{ pattern: 'p/a', weight: 3 }]);
    // v6 `round_robin` meant BURSTY WEIGHTED slots, not equal turns — it must keep
    // its weight proportions, so it moves to the smooth weighted rotation too.
    assert.equal((tiers.pro as Record<string, unknown>).selection, 'weighted_round_robin');
    assert.equal((tiers.ultra as Record<string, unknown>).selection, 'priority');
    assert.equal((tiers.lite as Record<string, unknown>).selection, undefined);
    assert.deepEqual(tiers.exclude, ['blocked/*']);
    const combos = routing.combos as Array<Record<string, unknown>>;
    assert.equal(combos[0].selection, 'weighted_round_robin');
    assert.equal(combos[1].selection, 'priority');
    assert.ok(warnings.some((w) => w.includes('weighted_round_robin')));
    assert.ok(warnings.some((w) => w.includes('`round_robin`')));

    // The runtime view is canonical too — registry and console read through it.
    const flat = toRuntimeConfig(disk) as unknown as RouterConfig;
    assert.equal(flat.tiers?.plus?.selection, 'weighted_round_robin');
    assert.equal(flat.combos?.[0].selection, 'weighted_round_robin');

    // Unknown spellings are left to loadConfig's cleaners, never rewritten;
    // an input without routing still gains the v22 auto membership shells.
    const weird = migrateConfig({
      schemaVersion: 6,
      routing: { tiers: { plus: { selection: 'weird' } } },
    }).disk as Record<string, unknown>;
    const weirdTiers = (weird.routing as Record<string, unknown>).tiers as Record<string, Record<string, unknown>>;
    assert.equal(weirdTiers.plus.selection, 'weird');
    const empty = migrateConfig({ schemaVersion: 6, client: { port: 4700 } }).disk as Record<string, unknown>;
    assert.deepEqual((empty.routing as Record<string, unknown>).tiers, {
      lite: { membershipMode: 'auto' },
      plus: { membershipMode: 'auto' },
      pro: { membershipMode: 'auto' },
      ultra: { membershipMode: 'auto' },
    });
  });

  it('v7 → v8: a combo member `effortMap` round-trips untouched (identity step), nothing else moves', () => {
    const combos = [
      { id: 'c1', models: [{ id: 'p/a', effortMap: { none: 'high', max: 'medium' } }] },
      { id: 'c2', models: ['p/b'] },
    ];
    const before = {
      schemaVersion: 7,
      routing: { tiers: { lite: { members: ['p/a'] } }, combos },
    };
    const { disk, fromVersion, warnings } = migrateConfig(structuredClone(before));
    assert.equal(fromVersion, 7);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    const routing = (disk as Record<string, Record<string, unknown>>).routing;
    // Per-member key survives verbatim; no combo-level key is materialised
    // (identity, never a rewrite).
    assert.deepEqual(routing.combos, combos);
    assert.equal('effortMap' in (routing.combos as Array<Record<string, unknown>>)[1], false);
    assert.deepEqual((routing.tiers as Record<string, unknown>).lite, {
      members: ['p/a'],
      membershipMode: 'manual',
    });
    assert.ok(warnings.some((w) => w.includes('routing.combos[].models[].effortMap')));

    // Runtime view carries it through, so the registry/console read it.
    const flat = toRuntimeConfig(disk) as unknown as RouterConfig;
    const member0 = flat.combos?.[0].models[0];
    assert.deepEqual(member0 && typeof member0 === 'object' ? member0.effortMap : undefined, { none: 'high', max: 'medium' });
    assert.equal(typeof flat.combos?.[1].models[0], 'string');
  });

  it('v7 → v8 is idempotent and materialises the v22 auto membership shells once', () => {
    const raw = { schemaVersion: 7, client: { port: 4700 } };
    const once = migrateConfig(structuredClone(raw)).disk as Record<string, unknown>;
    assert.deepEqual((once.routing as Record<string, unknown>).tiers, {
      lite: { membershipMode: 'auto' },
      plus: { membershipMode: 'auto' },
      pro: { membershipMode: 'auto' },
      ultra: { membershipMode: 'auto' },
    });
    const twice = migrateConfig(structuredClone(once)).disk as Record<string, unknown>;
    assert.deepEqual(twice, once);
  });

  it('v14 → v15: routing.auto.starter is retired; starter:false becomes judge.adoptThreshold 0', () => {
    const legacy = {
      schemaVersion: 14,
      routing: { auto: { starter: true, allowedTiers: [] }, learning: { mode: 'shadow' } },
    };
    const { disk, fromVersion, warnings } = migrateConfig(structuredClone(legacy));
    assert.equal(fromVersion, 14);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    const routing = (disk as Record<string, Record<string, unknown>>).routing as Record<string, unknown>;
    assert.deepEqual(routing.auto, { allowedTiers: [] });
    assert.ok(warnings.some((w) => w.includes('routing.auto.starter')));

    // `starter: false` meant full judge adoption, which exists only as the
    // adoption threshold; an explicit threshold the old flag ignored is
    // overwritten because that is what the file actually produced.
    const off = migrateConfig({
      schemaVersion: 14,
      routing: { auto: { starter: false }, judge: { adoptThreshold: 0.9 } },
    }).disk as unknown as { routing?: Record<string, unknown> };
    const offRouting = (off.routing ?? {}) as { auto?: unknown; judge?: Record<string, unknown> };
    assert.equal('auto' in offRouting, false);
    assert.equal(offRouting.judge?.adoptThreshold, 0);
    const offFlat = toRuntimeConfig(off as never) as RouterConfig;
    assert.equal(offFlat.judge?.adoptThreshold, 0);

    // Idempotent: a stamped v15 re-save is unchanged.
    const once = migrateConfig(structuredClone(legacy)).disk;
    assert.deepEqual(migrateConfig(structuredClone(once)).disk, once);
  });

  it('v15 → v16: routing.learning and routing.judge.priorWeight are retired', () => {
    const legacy = {
      schemaVersion: 15,
      routing: {
        auto: { allowedTiers: ['plus', 'pro'] },
        learning: { mode: 'on', minObservations: 10 },
        judge: { adoptThreshold: 0.7, priorWeight: 0.5 },
      },
    };
    const { disk, fromVersion, warnings } = migrateConfig(structuredClone(legacy));
    assert.equal(fromVersion, 15);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    const routing = (disk as Record<string, Record<string, unknown>>).routing as Record<string, unknown>;
    assert.equal('learning' in routing, false);
    assert.deepEqual(routing.auto, { allowedTiers: ['plus', 'pro'] });
    assert.deepEqual(routing.judge, { adoptThreshold: 0.7 });
    assert.ok(warnings.some((w) => w.includes('routing.learning')));

    // Runtime view carries neither retired key.
    const flat = toRuntimeConfig(disk as never) as unknown as RouterConfig & { learning?: unknown; judge?: Record<string, unknown> };
    assert.equal(flat.learning, undefined);
    assert.equal(flat.judge?.priorWeight, undefined);

    // Idempotent: a stamped v16 re-save is unchanged.
    const once = migrateConfig(structuredClone(legacy)).disk;
    assert.deepEqual(migrateConfig(structuredClone(once)).disk, once);
  });

  it('v16 → v17 is an identity that exposes routing.effortFallback', () => {
    const raw = {
      schemaVersion: 16,
      routing: { strategy: 'smart', costEscalation: 'never', auto: { allowedTiers: ['plus'] } },
    };
    const { disk, fromVersion, warnings } = migrateConfig(structuredClone(raw));
    assert.equal(fromVersion, 16);
    assert.equal(disk.schemaVersion, SCHEMA_VERSION);
    assert.ok(warnings.some((w) => w.includes('routing.effortFallback')));
    assert.deepEqual(migrateConfig(structuredClone(disk)).disk, disk);

    // The layout row makes the new key survive BOTH directions.
    const back = toDiskConfig({ routing: { mode: 'smart', effortFallback: 'nearest' } });
    assert.equal(back.routing?.effortFallback, 'nearest');
  });
});

describe('v18 → v19: outbound client identity is MATERIALISED, not defaulted at runtime', () => {
  const v18 = (upstream?: Record<string, unknown>) => ({
    schemaVersion: 18,
    client: { port: 4000 },
    ...(upstream ? { upstream } : {}),
  });

  it('writes the shipped defaults into a file that has no section', () => {
    const { disk } = migrateConfig(v18());
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    assert.deepEqual(upstream.clientIdentity, {
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: [],
    });
  });

  it('writes them into an upstream group that exists but lacks the section', () => {
    const { disk } = migrateConfig(v18({ proxy: { mode: 'manual' } }));
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    assert.deepEqual(upstream.clientIdentity, {
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: [],
    });
    assert.deepEqual(upstream.proxy, {
      mode: 'manual',
      mihomo: { dns: { viaProxy: true, nameservers: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'] } },
    });
  });

  it('NEVER overwrites an operator section that already exists', () => {
    const { disk } = migrateConfig(v18({ clientIdentity: { stripRequestHeaders: ['x-mine-*'] } }));
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    assert.deepEqual(upstream.clientIdentity, { stripRequestHeaders: ['x-mine-*'] });
  });

  it('preserves an explicitly empty list — "I turned it off" survives the upgrade', () => {
    const { disk } = migrateConfig(v18({ clientIdentity: { stripRequestHeaders: [] } }));
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    assert.deepEqual(upstream.clientIdentity, { stripRequestHeaders: [] });
  });

  it('is idempotent — re-running the step changes nothing', () => {
    const once = migrateConfig(v18()).disk as Record<string, unknown>;
    const twice = migrateConfig(once).disk as Record<string, unknown>;
    assert.deepEqual(twice, once);
  });

  it('leaves a malformed upstream node alone instead of destroying it', () => {
    for (const bad of ['not-an-object', ['array'], 42]) {
      const { disk } = migrateConfig({ schemaVersion: 18, client: { port: 4000 }, upstream: bad });
      assert.equal((disk as Record<string, unknown>).upstream, bad);
    }
  });

  it('the materialised section round-trips through the runtime shape', () => {
    const { disk } = migrateConfig(v18());
    const flat = toRuntimeConfig(disk as never) as Record<string, unknown>;
    assert.deepEqual(flat.clientIdentity, {
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: [],
    });
    const redisk = { schemaVersion: SCHEMA_VERSION, ...toDiskConfig(flat as never) };
    assert.deepEqual((redisk as Record<string, Record<string, unknown>>).upstream.clientIdentity, {
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: [],
    });
  });
});


describe('v19 → v20: leak-safe proxy core DNS defaults are MATERIALISED on disk', () => {
  const DNS = {
    viaProxy: true,
    nameservers: ['https://1.1.1.1/dns-query', 'https://8.8.8.8/dns-query'],
  };
  const v19 = (upstream?: Record<string, unknown>) => ({
    schemaVersion: 19,
    client: { port: 4000 },
    ...(upstream ? { upstream } : {}),
  });

  it('writes the shipped DNS defaults into a file that has no section', () => {
    const { disk } = migrateConfig(v19());
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    const proxy = upstream.proxy as Record<string, Record<string, unknown>>;
    assert.deepEqual(proxy.mihomo.dns, DNS);
  });

  it('adds DNS to an existing mihomo block without touching siblings', () => {
    const { disk } = migrateConfig(
      v19({ proxy: { mode: 'mihomo', mihomo: { enabled: true, mixedPort: 7891 } } })
    );
    const proxy = (disk as Record<string, Record<string, Record<string, unknown>>>).upstream.proxy;
    assert.equal(proxy.mode, 'mihomo');
    assert.equal(proxy.mihomo.enabled, true);
    assert.equal(proxy.mihomo.mixedPort, 7891);
    assert.deepEqual(proxy.mihomo.dns, DNS);
  });

  it('NEVER overwrites an existing dns block (full, partial or explicit direct)', () => {
    const custom = { viaProxy: false, nameservers: ['223.5.5.5'] };
    const partial = { viaProxy: false };
    const explicitNull = null;
    for (const dns of [custom, partial, explicitNull]) {
      const { disk } = migrateConfig(v19({ proxy: { mihomo: { dns } } }));
      const mihomo = (disk as Record<string, Record<string, Record<string, unknown>>>).upstream.proxy.mihomo;
      assert.deepEqual(mihomo.dns, dns);
    }
  });

  it('leaves malformed parent nodes alone instead of replacing them', () => {
    for (const bad of ['not-an-object', ['array'], 42, null]) {
      const cases: Array<Record<string, unknown>> = [
        { upstream: bad },
        { upstream: { proxy: bad } },
        { upstream: { proxy: { mihomo: bad } } },
      ];
      for (const upstream of cases) {
        const disk = migrateConfig({ schemaVersion: 19, client: { port: 4000 }, ...upstream }).disk as Record<
          string,
          unknown
        >;
        assert.deepEqual(disk.upstream, upstream.upstream);
      }
    }
  });

  it('is idempotent — re-running the step changes nothing', () => {
    const once = migrateConfig(v19()).disk as Record<string, unknown>;
    const twice = migrateConfig(once).disk as Record<string, unknown>;
    assert.deepEqual(twice, once);
  });

  it('the materialised DNS block round-trips through the runtime shape', () => {
    const { disk } = migrateConfig(v19());
    const flat = toRuntimeConfig(disk as never) as Record<string, unknown>;
    assert.deepEqual((flat.proxy as Record<string, Record<string, unknown>>).mihomo.dns, DNS);
    const redisk = { schemaVersion: SCHEMA_VERSION, ...toDiskConfig(flat as never) };
    assert.deepEqual(
      (redisk as Record<string, Record<string, Record<string, unknown>>>).upstream.proxy.mihomo.dns,
      DNS
    );
  });

  it('v18 → v20 materialises both clientIdentity and DNS defaults', () => {
    const { disk } = migrateConfig({ schemaVersion: 18, client: { port: 4000 } });
    const upstream = (disk as Record<string, Record<string, unknown>>).upstream;
    assert.deepEqual(upstream.clientIdentity, {
      stripRequestHeaders: ['x-anthropic-*'],
      appendRequestHeaders: [],
    });
    assert.deepEqual((upstream.proxy as Record<string, Record<string, unknown>>).mihomo.dns, DNS);
  });
});

describe('v25 → v26 retires retry.failover.maxAttempts', () => {
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  const retryOf = (disk: unknown) => asRecord(asRecord(asRecord(disk)?.resilience)?.retry);
  const failoverOf = (disk: unknown) => asRecord(retryOf(disk)?.failover);

  it('drops maxAttempts and keeps the rest of the retry block', () => {
    const { disk } = migrateConfig({
      schemaVersion: 25,
      client: { port: 4000 },
      resilience: {
        retry: {
          enabled: true,
          inplace: { enabled: true, maxAttempts: 1, backoffMs: 10 },
          failover: { enabled: true, maxAttempts: 3, tierCrossPolicy: 'same_tier_only' },
        },
      },
    });
    const retry = retryOf(disk);
    assert.equal(asRecord(retry?.inplace)?.maxAttempts, 1);
    assert.deepEqual(retry?.failover, { enabled: true, tierCrossPolicy: 'same_tier_only' });
    assert.equal('maxAttempts' in (failoverOf(disk) ?? {}), false);
  });

  it('removes an empty failover node when maxAttempts was its only key', () => {
    const { disk } = migrateConfig({
      schemaVersion: 25,
      client: { port: 4000 },
      resilience: { retry: { enabled: true, failover: { maxAttempts: 2 } } },
    });
    const retry = retryOf(disk);
    assert.equal('failover' in (retry ?? {}), false);
    assert.equal(retry?.enabled, true);
  });

  it('leaves a retry block without failover.maxAttempts untouched', () => {
    const { disk } = migrateConfig({
      schemaVersion: 25,
      client: { port: 4000 },
      resilience: { retry: { enabled: true, failover: { enabled: false } } },
    });
    assert.deepEqual(retryOf(disk)?.failover, { enabled: false });
  });
});

describe('v25 → v27 chains retry retirement and both breaker scope renames', () => {
  const asRecord = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

  it('rewrites pair trip scopes and drops failover.maxAttempts in one walk', () => {
    const input = {
      schemaVersion: 25,
      client: { port: 4000 },
      resilience: {
        circuitBreaker: {
          rules: {
            trip: {
              rateLimit: { enabled: true, scope: 'pair' },
              auth: { enabled: true, scope: 'credential' },
            },
          },
        },
        retry: { enabled: true, failover: { enabled: true, maxAttempts: 3 } },
      },
    };
    const first = migrateConfig(input);
    assert.equal(first.fromVersion, 25);
    assert.equal(first.disk.schemaVersion, SCHEMA_VERSION);
    const resilience = asRecord((first.disk as Record<string, unknown>).resilience);
    const breaker = asRecord(resilience?.circuitBreaker);
    const rules = asRecord(breaker?.rules);
    const trip = asRecord(rules?.trip);
    assert.deepEqual(asRecord(trip?.rateLimit), { enabled: true, scope: 'model_credential' });
    assert.deepEqual(asRecord(trip?.auth), { enabled: true, scope: 'provider_credential' });
    const retry = asRecord(resilience?.retry);
    assert.deepEqual(asRecord(retry?.failover), { enabled: true });

    const second = migrateConfig(first.disk);
    assert.equal(second.fromVersion, SCHEMA_VERSION);
    assert.deepEqual(second.disk, first.disk);
  });
});
