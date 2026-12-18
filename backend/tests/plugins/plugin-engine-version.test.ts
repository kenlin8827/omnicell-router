import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_SUPPORTED_PLUGIN_API,
  PLUGIN_AXIS_API,
  PLUGIN_ENGINE_VERSION,
  PLUGIN_TYPES,
  SUPPORTED_PLUGIN_API,
  minSupportedPluginApi,
  pluginApiVersions,
  pluginEngineCompatibility,
  pluginEngineRefusal,
  primaryPluginApiVersion,
  supportedPluginApi,
  validatePluginManifest,
} from '../../src/plugins/manifest.js';

/**
 * The engine declaration (ADR-0036 Amendment 1 + Amendment 6). ONE integer
 * per extension axis (`PluginType`), compared against `PLUGIN_AXIS_API[type]`.
 * Single-part manifests declare `apiVersion` at the top level; multi-part
 * manifests declare `apiVersion` per part (or keep legacy top-level
 * `apiVersion` for backward compatibility).
 */

const manifest = (extra: Record<string, unknown> = {}) =>
  ({
    id: 'p',
    name: 'P',
    version: '1.0.0',
    apiVersion: supportedPluginApi('model-service'),
    type: 'model-service',
    wires: ['w'],
    ...extra,
  }) as Parameters<typeof pluginEngineCompatibility>[0];

describe('plugin engine: per-axis contract windows (ADR-0036 Amendment 6)', () => {
  it('defines a valid window for every PluginType and keeps derived legacy constants consistent', () => {
    for (const type of PLUGIN_TYPES) {
      const w = PLUGIN_AXIS_API[type];
      assert.equal(Number.isInteger(w.min), true);
      assert.equal(Number.isInteger(w.current), true);
      assert.ok(w.min >= 1 && w.min <= w.current);
      assert.equal(supportedPluginApi(type), w.current);
      assert.equal(minSupportedPluginApi(type), w.min);
    }
    assert.equal(PLUGIN_ENGINE_VERSION, SUPPORTED_PLUGIN_API);
    assert.equal(SUPPORTED_PLUGIN_API, Math.max(...Object.values(PLUGIN_AXIS_API).map((w) => w.current)));
    assert.equal(MIN_SUPPORTED_PLUGIN_API, Math.min(...Object.values(PLUGIN_AXIS_API).map((w) => w.min)));
  });

  it('admits EVERY contract in each axis window', () => {
    for (const type of PLUGIN_TYPES) {
      const w = PLUGIN_AXIS_API[type];
      for (let api = w.min; api <= w.current; api++) {
        const extra =
          type === 'model-service'
            ? { type, wires: ['w'], apiVersion: api }
            : type === 'client-gateway'
              ? { type, wires: undefined, hosts: ['api.example.com'], apiVersion: api }
              : { type, wires: undefined, apiVersion: api };
        const declared = manifest(extra);
        assert.equal(pluginEngineCompatibility(declared).compatible, true, `${type} contract ${api} must load`);
        assert.equal(pluginEngineRefusal(declared), undefined, `${type} contract ${api} must not be refused`);
        assert.doesNotThrow(() => validatePluginManifest(declared, 'plugin'), `${type} contract ${api} must validate`);
      }
    }
  });

  it('isolates axis windows: local-engine rejects apiVersion 2 while other axes accept 2', () => {
    const localV2 = manifest({ type: 'local-engine', wires: undefined, apiVersion: 2 });
    const localVerdict = pluginEngineCompatibility(localV2);
    assert.equal(localVerdict.compatible, false);
    if (!localVerdict.compatible) {
      assert.equal(localVerdict.reason, 'contract-too-old');
      assert.equal(localVerdict.axis, 'local-engine');
    }
    assert.match(pluginEngineRefusal(localV2) ?? '', /targets local-engine plugin contract 2/);

    for (const type of ['model-service', 'client-gateway', 'client-adapter'] as const) {
      const extra =
        type === 'model-service'
          ? { type, wires: ['w'], apiVersion: 2 }
          : type === 'client-gateway'
            ? { type, hosts: ['api.example.com'], apiVersion: 2 }
            : { type, wires: undefined, apiVersion: 2 };
      assert.equal(pluginEngineCompatibility(manifest(extra)).compatible, true, `${type} v2 must remain compatible`);
    }
  });

  it('lets a package on this engine through, and says nothing about it', () => {
    const verdict = pluginEngineCompatibility(manifest());
    assert.equal(verdict.compatible, true);
    assert.equal(pluginEngineRefusal(manifest()), undefined);
  });

  it('refuses a contract NEWER than an axis supports, and names the axis and gateway', () => {
    const future = supportedPluginApi('model-service') + 1;
    const newer = manifest({ apiVersion: future });
    const verdict = pluginEngineCompatibility(newer);
    assert.equal(verdict.compatible ? undefined : verdict.reason, 'contract-too-new');
    const refusal = pluginEngineRefusal(newer) ?? '';
    assert.match(refusal, /targets model-service plugin contract \d+, newer than this gateway's/);
    // The remedy names the GATEWAY: reinstalling the same file moves nothing.
    assert.match(refusal, /update OmniCellRouter to use this plugin/);
  });

  it('refuses a RETIRED contract, and points at the PLUGIN', () => {
    // Distinct sentence on purpose: the operator's action is the opposite one.
    const retired = minSupportedPluginApi('model-service') - 1;
    assert.ok(retired >= 0);
    const old = manifest({ apiVersion: retired });
    const verdict = pluginEngineCompatibility(old);
    assert.equal(verdict.compatible ? undefined : verdict.reason, 'contract-too-old');
    const refusal = pluginEngineRefusal(old) ?? '';
    assert.match(refusal, /targets model-service plugin contract \d+, which this gateway no longer supports/);
    assert.match(refusal, /update the plugin to a newer release/);
  });

  it('supports per-part apiVersion on multi-part manifests and legacy top-level multi-part manifests', () => {
    const perPart = {
      id: 'mp',
      name: 'MP',
      version: '1.0.0',
      parts: [
        { type: 'client-adapter', apiVersion: 2 },
        { type: 'client-gateway', apiVersion: 3, hosts: ['api.example.com'] },
      ],
    } as Parameters<typeof pluginEngineCompatibility>[0];
    assert.doesNotThrow(() => validatePluginManifest(perPart, 'mp'));
    assert.equal(pluginEngineCompatibility(perPart).compatible, true);
    assert.deepEqual(pluginApiVersions(perPart), { 'client-adapter': 2, 'client-gateway': 3 });
    assert.equal(primaryPluginApiVersion(perPart), 3);

    const legacyMultiPart = {
      id: 'mp-legacy',
      name: 'MP Legacy',
      version: '1.0.0',
      apiVersion: 2,
      parts: [
        { type: 'client-adapter' },
        { type: 'client-gateway', hosts: ['api.example.com'] },
      ],
    } as Parameters<typeof pluginEngineCompatibility>[0];
    assert.doesNotThrow(() => validatePluginManifest(legacyMultiPart, 'mp-legacy'));
    assert.equal(pluginEngineCompatibility(legacyMultiPart).compatible, true);
    assert.deepEqual(pluginApiVersions(legacyMultiPart), { 'client-adapter': 2, 'client-gateway': 2 });
    assert.equal(primaryPluginApiVersion(legacyMultiPart), 2);
  });

  it('reports every failing axis when multiple parts in a multi-part manifest are incompatible', () => {
    const multiBad = {
      id: 'mp-bad',
      name: 'MP Bad',
      version: '1.0.0',
      parts: [
        { type: 'client-adapter', apiVersion: minSupportedPluginApi('client-adapter') - 1 },
        { type: 'client-gateway', apiVersion: supportedPluginApi('client-gateway') + 1, hosts: ['api.example.com'] },
      ],
    } as Parameters<typeof pluginEngineCompatibility>[0];
    const verdict = pluginEngineCompatibility(multiBad);
    assert.equal(verdict.compatible, false);
    if (!verdict.compatible) {
      assert.equal(verdict.mismatches.length, 2);
    }
    const refusal = pluginEngineRefusal(multiBad) ?? '';
    assert.match(refusal, /client-adapter/);
    assert.match(refusal, /client-gateway/);
    assert.match(refusal, /update OmniCellRouter and the plugin/);
  });

  it('judges by the DECLARATION, never by the package version', () => {
    // `version` is the package's own release and has no say in compatibility:
    // a brand-new package on a foreign contract is still refused.
    const v = pluginEngineCompatibility(manifest({ version: '99.0.0' }));
    assert.equal(v.compatible, true);
    assert.equal(pluginEngineCompatibility(manifest({ apiVersion: SUPPORTED_PLUGIN_API + 1, version: '0.0.1' })).compatible, false);
  });
});

describe('plugin engine: `engines` is retired', () => {
  it('ignores a legacy `engines` declaration instead of reading it', () => {
    // Old packages still carry the field. Reading it would resurrect the
    // second vocabulary; rejecting it would fail packages for a field that
    // used to be required. It is simply not read.
    const withLegacy = manifest({ engines: { plugin: '^99' } });
    assert.equal(pluginEngineCompatibility(withLegacy).compatible, true);
    assert.doesNotThrow(() => validatePluginManifest(withLegacy, 'plugin'));
  });

  it('no longer validates the old window grammar', () => {
    // `1.x` used to be a packaging failure; with the field retired it is just
    // an unread key, and refusing it would be validating a contract that no
    // longer exists.
    assert.doesNotThrow(() => validatePluginManifest(manifest({ engines: { plugin: '1.x' } }), 'plugin'));
  });

  it('still requires a POSITIVE INTEGER apiVersion', () => {
    for (const bad of [0, -1, 1.5, '1', null, undefined]) {
      assert.throws(
        () => validatePluginManifest(manifest({ apiVersion: bad }), 'plugin'),
        /apiVersion must be a positive integer/,
        String(bad)
      );
    }
  });
});