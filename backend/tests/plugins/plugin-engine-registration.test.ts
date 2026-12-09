import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadInstalledPlugins } from '../../src/plugins/host.js';
import { ENGINES, unregisterEngine } from '../../src/local/engines.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';

/**
 * An engine's registration id is its OWN vocabulary, never the package id
 * (ADR-0048 §2: the two may differ by design). The load
 * sweep used to key on package ids, so such an engine was unregistered at the
 * end of the very load that registered it — the console showed a loaded plugin
 * row and no engine. That is a silent production loss, so it is pinned here.
 */

const PACKAGE = 'engine-alias';
const ENGINE = 'alias-engine';

function writeSourceTree(root: string, packageId: string, engineId: string): void {
  const dir = join(root, packageId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'plugin.json'),
    JSON.stringify({ id: packageId, name: packageId, version: '0.0.1', apiVersion: SUPPORTED_PLUGIN_API, type: 'local-engine' })
  );
  // The engine def is plain data for the loader; the id differs from the
  // package id on purpose — that is the case this test exists for.
  writeFileSync(
    join(dir, 'index.js'),
    `export function createPlugin() { return { engine: { id: ${JSON.stringify(engineId)}, name: 'Alias Engine' } }; }`
  );
}

const savedSrc = process.env.OCR_PLUGIN_SRC_DIR;
const scratch = mkdtempSync(join(tmpdir(), 'ocr-plugin-engine-reg-'));

afterEach(() => {
  if (savedSrc === undefined) delete process.env.OCR_PLUGIN_SRC_DIR;
  else process.env.OCR_PLUGIN_SRC_DIR = savedSrc;
  unregisterEngine(ENGINE);
  unregisterEngine('alias-two');
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(() => {
  mkdirSync(scratch, { recursive: true });
});

describe('a package engine whose id differs from its package id', () => {
  it('survives the load sweep and is dropped only when its package is gone', async () => {
    writeSourceTree(scratch, PACKAGE, ENGINE);
    process.env.OCR_PLUGIN_SRC_DIR = scratch;

    const views = await loadInstalledPlugins();
    expect(views.find((v) => v.id === PACKAGE)?.loaded).toBe(true);
    expect(ENGINES.filter((e) => e.id === ENGINE)).toHaveLength(1);
    expect(ENGINES.find((e) => e.id === ENGINE)?.source).toBe('plugin');

    // A reload re-registers in place — never a duplicate row.
    await loadInstalledPlugins();
    expect(ENGINES.filter((e) => e.id === ENGINE)).toHaveLength(1);

    // Removing the package still sweeps its engine: the fix must not turn
    // into "package engines are never unregistered".
    rmSync(join(scratch, PACKAGE), { recursive: true, force: true });
    await loadInstalledPlugins();
    expect(ENGINES.some((e) => e.id === ENGINE)).toBe(false);
  });
});

describe('the load sweep', () => {
  it('drops EVERY orphaned engine, not just the first', async () => {
    writeSourceTree(scratch, PACKAGE, ENGINE);
    writeSourceTree(scratch, 'engine-two', 'alias-two');
    process.env.OCR_PLUGIN_SRC_DIR = scratch;

    await loadInstalledPlugins();
    expect(ENGINES.some((e) => e.id === ENGINE)).toBe(true);
    expect(ENGINES.some((e) => e.id === 'alias-two')).toBe(true);

    rmSync(join(scratch, PACKAGE), { recursive: true, force: true });
    rmSync(join(scratch, 'engine-two'), { recursive: true, force: true });
    await loadInstalledPlugins();
    expect(ENGINES.some((e) => e.id === ENGINE)).toBe(false);
    expect(ENGINES.some((e) => e.id === 'alias-two')).toBe(false);
  });
});

describe('a package engine id that collides with a built-in', () => {
  it('is refused, and the built-in engine keeps its row', async () => {
    writeSourceTree(scratch, 'engine-shadow', 'llamacpp');
    process.env.OCR_PLUGIN_SRC_DIR = scratch;

    const views = await loadInstalledPlugins();
    expect(views.find((v) => v.id === 'engine-shadow')?.loaded).toBe(false);
    const rows = ENGINES.filter((e) => e.id === 'llamacpp');
    expect(rows).toHaveLength(1);
    expect(rows[0].source).toBe('core');
  });
});
