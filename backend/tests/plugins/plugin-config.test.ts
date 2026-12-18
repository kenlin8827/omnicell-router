import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePluginConfig, mergedPluginConfig, validatePluginConfig, invalidatePluginConfigCache, pluginConfigPath, readStoredConfig } from '../../src/plugins/config.js';
import type { PluginConfigField } from '../../src/plugins/types.js';

/**
 * Plugin-level configuration (ADR-0017 §7): schema validation, artifact store,
 * merge precedence (defaults ← stored), and the host-side read/apply API
 * against the real dev-tree `cursor` manifest.
 */

const schema: PluginConfigField[] = [
  { key: 'enabled', type: 'boolean', default: true },
  { key: 'count', type: 'number', default: 3, min: 1, max: 10 },
  { key: 'label', type: 'string', default: 'x' },
  { key: 'tags', type: 'string[]', default: ['a'] },
  { key: 'mode', type: 'enum', values: ['fast', 'slow'], default: 'fast' },
];

describe('plugin config: validation', () => {
  it('fills defaults when nothing is stored', () => {
    const { values, warnings } = validatePluginConfig(schema, {});
    assert.deepEqual(values, { enabled: true, count: 3, label: 'x', tags: ['a'], mode: 'fast' });
    assert.deepEqual(warnings, []);
  });

  it('accepts valid stored values', () => {
    const { values } = validatePluginConfig(schema, { enabled: false, count: 7, label: 'y', tags: ['b', 'c'], mode: 'slow' });
    assert.deepEqual(values, { enabled: false, count: 7, label: 'y', tags: ['b', 'c'], mode: 'slow' });
  });

  it('accepts an empty string for a string field (blank default round-trips)', () => {
    // The console posts the FULL merged object on every save, so a field whose
    // declared default is '' arrives as '' — rejecting it warned about a
    // perfectly valid value and made every save look lossy.
    const { values, warnings } = validatePluginConfig(schema, { enabled: true, count: 3, label: '', tags: [], mode: 'fast' });
    assert.equal(values.label, '');
    assert.deepEqual(warnings, []);
  });

  it('falls back to the default on a wrong-typed or out-of-range value', () => {
    const { values, warnings } = validatePluginConfig(schema, { enabled: 'yes', count: 99, tags: 'nope', mode: 'warp' });
    assert.deepEqual(values, { enabled: true, count: 3, label: 'x', tags: ['a'], mode: 'fast' });
    assert.equal(warnings.length, 4);
  });

  it('drops unknown keys with a warning', () => {
    const { values, warnings } = validatePluginConfig(schema, { bogus: 1 });
    assert.equal(values.bogus, undefined);
    assert.ok(warnings.some((w) => w.includes('bogus')));
  });

  it('exposes nothing for a plugin without a schema', () => {
    const { values, warnings } = validatePluginConfig(undefined, { sneaky: 1 });
    assert.deepEqual(values, {});
    assert.ok(warnings.length > 0);
  });
});

describe('plugin config: artifact store', () => {
  it('persists only non-default values and merges them back', () => {
    const id = 'test-plugin-artifact';
    const written = writePluginConfig(id, schema, { count: 5 });
    assert.equal(written.values.count, 5);
    assert.equal(written.values.label, 'x', 'defaults survive the merge');

    const stored = JSON.parse(fs.readFileSync(pluginConfigPath(id), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(stored, { count: 5 }, 'defaults are never duplicated into the artifact');
    assert.deepEqual(mergedPluginConfig(id, schema), written.values);
  });

  it('a corrupt artifact degrades to defaults, never throws', () => {
    const id = 'test-plugin-corrupt';
    fs.mkdirSync(pluginConfigPath(id).replace(/[\\/][^\\/]+$/, ''), { recursive: true });
    fs.writeFileSync(pluginConfigPath(id), '{not json');
    invalidatePluginConfigCache(id);
    assert.deepEqual(readStoredConfig(id), {});
    assert.equal(mergedPluginConfig(id, schema).count, 3);
  });

  it('invalidation re-reads a hand-edited artifact', () => {
    const id = 'test-plugin-reload';
    writePluginConfig(id, schema, { count: 4 });
    assert.equal(mergedPluginConfig(id, schema).count, 4);
    fs.writeFileSync(pluginConfigPath(id), JSON.stringify({ count: 9 }));
    invalidatePluginConfigCache(id);
    assert.equal(mergedPluginConfig(id, schema).count, 9);
  });
});

// The `cursor-gateway` plugin lives in the gitignored dev tree (/plugins/ is
// in .gitignore) and is absent on a fresh clone / CI. Bun's node:test compat
// layer ignores the `skip` option, so registration stays conditional and the
// whole describe is only registered when the dev tree exists.
//
// The source tier is OPT-IN (ADR-0017 §6): the loader reads no checkout unless
// `OCR_PLUGIN_SRC_DIR` names one, so this suite points it at the repo tree.
const sourceTree = path.resolve(import.meta.dirname, '../../../plugins');
const cursorGatewayPluginJson = path.join(sourceTree, 'cursor-gateway/plugin.json');
if (fs.existsSync(cursorGatewayPluginJson)) {
  process.env.OCR_PLUGIN_SRC_DIR = sourceTree;
  describe('plugin config: host read/apply against the dev tree', () => {
    let tmpHome = '';
    let prevHome: string | undefined;

    before(() => {
      tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-plugin-cfg-'));
      prevHome = process.env.OCR_HOME;
      process.env.OCR_HOME = tmpHome;
    });

    after(() => {
      if (prevHome === undefined) delete process.env.OCR_HOME;
      else process.env.OCR_HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    });
    it('cursor-gateway declares its schema and answers merged values', async () => {
      const { loadInstalledPlugins, getPluginConfig, applyPluginConfig } = await import('../../src/plugins/host.js');
      await loadInstalledPlugins();
      const cfg = getPluginConfig('cursor-gateway');
      assert.ok(cfg, 'cursor-gateway must be loaded from the dev tree');
      // The manifest lives in the gitignored dev tree, so it grows without this
      // test: pin the SHAPE the drawer relies on (types, bounds, section refs)
      // instead of an exact key list, which would be a drift twin of the
      // manifest and red-flag every new field.
      const keys = cfg!.schema.map((f) => f.key);
      assert.ok(keys.includes('captureTraffic'), 'the capture switch is injected');
      assert.ok(keys.includes('previewBytes'));
      const fields = Object.fromEntries(cfg!.schema.map((f) => [f.key, f]));
      assert.equal(fields.captureTraffic.type, 'boolean');
      assert.equal(fields.previewBytes.type, 'number');
      assert.deepEqual([fields.previewBytes.min, fields.previewBytes.max], [256, 65536]);
      const sectionIds = new Set(cfg!.sections.map((s) => s.id));
      for (const field of cfg!.schema) {
        if (field.section !== undefined) assert.ok(sectionIds.has(field.section), `field '${field.key}' names a declared section`);
      }
      assert.equal(cfg!.values.captureTraffic, false);
      assert.equal(cfg!.values.previewBytes, 2048);

      const applied = await applyPluginConfig('cursor-gateway', { captureTraffic: true, previewBytes: 4096 });
      assert.equal(applied.values.captureTraffic, true);
      assert.equal(applied.values.previewBytes, 4096);
      const artifact = JSON.parse(fs.readFileSync(pluginConfigPath('cursor-gateway'), 'utf8')) as Record<string, unknown>;
      assert.deepEqual(artifact, { captureTraffic: true, previewBytes: 4096 });

      // Concrete-host gateways receive core `egress` first and `captureTraffic` second.
      assert.deepEqual(
        cfg!.schema.slice(0, 2).map((f) => f.key),
        ['egress', 'captureTraffic'],
      );
      const { isGatewayCaptureEnabled } = await import('../../src/plugins/gateways.js');
      assert.equal(isGatewayCaptureEnabled('cursor-gateway'), true);
      await applyPluginConfig('cursor-gateway', { captureTraffic: false, previewBytes: 4096 });
      assert.equal(isGatewayCaptureEnabled('cursor-gateway'), false);

      // The schema's bounds are the write contract, not decoration.
      const clamped = await applyPluginConfig('cursor-gateway', { previewBytes: 128 });
      assert.equal(clamped.values.previewBytes, 2048, 'below min 256 falls back to the default');
    });

    it('rejects unknown plugins, and a package with no settings still gets the core switch', async () => {
      const { loadInstalledPlugins, applyPluginConfig, getPluginConfig } = await import('../../src/plugins/host.js');
      await loadInstalledPlugins();
      await assert.rejects(() => applyPluginConfig('no-such-plugin', {}), /unknown or unloaded/);
      // A package that owns traffic always gets the outbound-egress switch from
      // core (ADR-0022 amendment), whether or not it declares settings of its
      // own. `workbuddy-models` declares its own fields, so this case covers the
      // MIXED shape too: the injected `egress` row lands alongside the package's
      // own keys, and a write of any OTHER key is dropped with a warning instead
      // of rejected. The package's own keys are asserted by prefix + membership
      // rather than an exact list — the plugin owns that list, and a new field
      // there must not turn a core contract into a plugin-manifest snapshot.
      const cfg = getPluginConfig('workbuddy-models');
      assert.ok(cfg, 'workbuddy-models must be loaded from the dev tree');
      const keys = cfg!.schema.map((f) => f.key);
      assert.equal(keys[0], 'egress', 'the core switch is injected first');
      assert.equal(keys.includes('captureTraffic'), false, 'model-service packages do not get captureTraffic');
      for (const own of ['autoCheckin', 'checkinNow']) {
        assert.ok(keys.includes(own), `package field '${own}' survives alongside the injected row`);
      }
      assert.equal(cfg!.values.egress, 'inherit');
      const expectedAutoCheckin = readStoredConfig('workbuddy-models').autoCheckin ?? false;
      assert.equal(cfg!.values.autoCheckin, expectedAutoCheckin, 'a package default or stored value is merged, never invented');
      const applied = await applyPluginConfig('workbuddy-models', { x: 1, egress: 'direct' });
      assert.equal(applied.values.egress, 'direct');
      assert.ok(applied.warnings.some((w) => w.includes('x')), 'an undeclared key is dropped, not stored');
    });

    it('refuses egress "proxy" while the outbound proxy is off, and writes nothing', async () => {
      // A gateway sent through the outbound proxy with none configured is a
      // contradictory config: the dial would be REFUSED (502), so the save is
      // rejected up front with the same advice instead of being discovered
      // from a broken host. Nothing may be written on a refused save.
      const { loadInstalledPlugins, applyPluginConfig } = await import('../../src/plugins/host.js');
      const { initProxyConfig } = await import('../../src/utils/proxy.js');
      await loadInstalledPlugins();
      const before = fs.readFileSync(pluginConfigPath('cursor-gateway'), 'utf8');
      initProxyConfig(undefined);
      try {
        await assert.rejects(
          () => applyPluginConfig('cursor-gateway', { egress: 'proxy' }),
          /no outbound proxy is configured/,
        );
      } finally {
        initProxyConfig(undefined);
      }
      assert.equal(fs.readFileSync(pluginConfigPath('cursor-gateway'), 'utf8'), before);
    });

    it('accepts egress "direct" with the outbound proxy off (the egress needs no proxy)', async () => {
      const { loadInstalledPlugins, applyPluginConfig } = await import('../../src/plugins/host.js');
      const { initProxyConfig } = await import('../../src/utils/proxy.js');
      await loadInstalledPlugins();
      initProxyConfig(undefined);
      try {
        const applied = await applyPluginConfig('cursor-gateway', { egress: 'direct', captureTraffic: true, previewBytes: 4096 });
        assert.equal(applied.values.egress, 'direct');
      } finally {
        initProxyConfig(undefined);
      }
    });

    it('still saves unrelated fields when a stored config already says "proxy"', async () => {
      // The guard refuses a TRANSITION, not a state: otherwise an install whose
      // egress was saved while the proxy was on could not edit anything after
      // the operator turned it off. The egress still refuses at dial time — that
      // is `resolveDialEgress`'s job, not the save path's.
      const { loadInstalledPlugins, applyPluginConfig } = await import('../../src/plugins/host.js');
      const { initProxyConfig } = await import('../../src/utils/proxy.js');
      await loadInstalledPlugins();
      initProxyConfig({ enabled: true, url: 'http://127.0.0.1:7890' } as never);
      await applyPluginConfig('cursor-gateway', { egress: 'proxy' });
      initProxyConfig(undefined);
      try {
        const applied = await applyPluginConfig('cursor-gateway', { egress: 'proxy', captureTraffic: false, previewBytes: 4096 });
        assert.equal(applied.values.previewBytes, 4096);
      } finally {
        initProxyConfig(undefined);
        await applyPluginConfig('cursor-gateway', { egress: 'inherit', captureTraffic: false, previewBytes: 4096 });
      }
    });
  });
}
