import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import {
  applyPluginConfig,
  ensurePresetProvider,
  forgetProviderRegistration,
  getModelServicePlugin,
  installPluginPackage,
  listInstalledPlugins,
  loadInstalledPlugins,
  pluginPackageZip,
  pluginProviderOrigins,
  pluginsRoot,
  setPluginDisabled,
  syncPluginPresets,
  uninstallPlugin,
} from '../../src/plugins/host.js';
import { getOcrHomeDir } from '../../src/cli/paths.js';
import { bundlePluginDir } from '../../src/plugins/pack.js';
import { SUPPORTED_PLUGIN_API } from '../../src/plugins/manifest.js';
import { importProviderDefsFromClient, readProviderDefsFile, writeProviderDefs } from '../../src/opencode/provider-defs.js';
import { deleteProviderDef } from '../../src/opencode/user-config.js';
import { materializeDefs } from '../../src/opencode/credentials/def-materialize.js';
import { resolveDefaultPaths } from '../../src/opencode/credentials/paths.js';

/** The RAW def node for an id, or undefined when the file has no such entry. */
const defOf = (pid: string) => readProviderDefsFile()?.providers?.[pid] as Record<string, unknown> | undefined;

/**
 * App-owned (`<pluginsRoot>/bundled/*.zip`, an explicitly staged package set —
 * nothing a release ships, ADR-0032) and third-party packages must coexist
 * under ONE deterministic contract (ADR-0017 §6): bundled wins over an
 * operator install, ids are namespaced, package tombstones instead of
 * deleting app-owned files, and the app-owned tier is recognised by MANIFEST
 * id (file names are free-form).
 */

const IDS = [
  'coexist-newer',
  'coexist-priority',
  'coexist-shadow',
  'coexist-survivor',
  'ocr-shadow',
  'coexist-shipped',
  'coexist-tombstone',
  'coexist-legacy',
  'coexist-broken-bundled',
  'coexist-assets',
  'coexist-changelog',
  'coexist-changelog-broken',
  'life-cycle-share-a',
  'life-cycle-share-b',
];

/** The refusal sentence for a contract newer than this engine, built from the
 *  shipped constant so an engine bump moves the assertion instead of rotting it. */
const TOO_NEW = new RegExp(
  `targets model-service plugin contract ${SUPPORTED_PLUGIN_API + 1}, newer than this gateway's ${SUPPORTED_PLUGIN_API}`
);

function packageZip(id: string, version: string, apiVersion = SUPPORTED_PLUGIN_API): Uint8Array {
  const manifest = { id, name: id, version, apiVersion, type: 'model-service', wires: [id] };
  return zipSync({
    'plugin.json': strToU8(JSON.stringify(manifest)),
    'index.js': strToU8('export function createPlugin() { return { createProvider() {} }; }'),
  });
}

function bareZip(id: string, manifest: Record<string, unknown>): Uint8Array {
  return zipSync({
    'plugin.json': strToU8(JSON.stringify(manifest)),
    'index.js': strToU8('export function createPlugin() { return { createProvider() {} }; }'),
  });
}

function writeBundled(id: string, version: string, fileName = `${id}.zip`): void {
  mkdirSync(join(pluginsRoot(), 'bundled'), { recursive: true });
  writeFileSync(join(pluginsRoot(), 'bundled', fileName), packageZip(id, version));
}

function readDisabledLedger(): string[] {
  try {
    return JSON.parse(readFileSync(join(pluginsRoot(), 'disabled.json'), 'utf8')) as string[];
  } catch {
    return [];
  }
}

function removePackageFiles(id: string): void {
  rmSync(join(pluginsRoot(), 'bundled'), { recursive: true, force: true });
  rmSync(join(pluginsRoot(), `${id}.zip`), { force: true });
  rmSync(join(pluginsRoot(), 'unpacked', id), { recursive: true, force: true });
}

afterEach(async () => {
  for (const id of IDS) {
    removePackageFiles(id);
    await setPluginDisabled(id, false);
  }
});

describe('plugin coexistence: official vs third-party', () => {
  it('PARKS another contract version at install, and keeps refusing it at load', async () => {
    const id = 'coexist-newer';
    const mismatched = packageZip(id, '1.0.0', SUPPORTED_PLUGIN_API + 1);
    // ADR-0036 §5 (amended): the bytes land — a fresh id has nothing to
    // displace — and the loader turns the package into a disabled row that
    // adopts it in place once the mismatch is resolved.
    installPluginPackage(mismatched);
    expect(existsSync(join(pluginsRoot(), `${id}.zip`))).toBe(true);

    // `loadInstalledPlugins()` returns only the LIVE load result; an
    // incompatible package is a console row, never a loaded plugin.
    expect((await loadInstalledPlugins()).some((v) => v.id === id)).toBe(false);
    const view = listInstalledPlugins().find((v) => v.id === id);
    expect(view?.loaded).toBe(false);
    expect(view?.disabled).toBe(true);
    expect(view?.incompatible).toBe(true);
    expect(view?.error ?? '').toMatch(TOO_NEW);
  });

  it('refuses an incompatible upload that would DISPLACE a working install', () => {
    // Install is over-the-top and the console's rollback path deliberately
    // skips incompatible rows, so parking over a package that WORKS would trade
    // a running plugin for a dead one with nothing to restore it from.
    const id = 'coexist-survivor';
    installPluginPackage(packageZip(id, '1.0.0'));
    let message = '';
    try {
      installPluginPackage(packageZip(id, '2.0.0', SUPPORTED_PLUGIN_API + 1));
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(TOO_NEW);
    expect(message).toMatch(/refused to replace the working/);

    // The working install is untouched — bytes and version both.
    const kept = unzipSync(new Uint8Array(readFileSync(join(pluginsRoot(), `${id}.zip`))))['plugin.json'];
    expect(JSON.parse(new TextDecoder().decode(kept)).version).toBe('1.0.0');
  });

  it('lets a parked row be replaced by another parked package', () => {
    // Neither copy can run, so the "protect the working install" rule does not
    // apply: an operator re-uploading a newer file for the same id is not
    // forced to uninstall the dead one first.
    const id = 'coexist-newer';
    installPluginPackage(packageZip(id, '1.0.0', SUPPORTED_PLUGIN_API + 1));
    installPluginPackage(packageZip(id, '2.0.0', SUPPORTED_PLUGIN_API + 1));
    const zip = unzipSync(new Uint8Array(readFileSync(join(pluginsRoot(), `${id}.zip`))))['plugin.json'];
    expect(JSON.parse(new TextDecoder().decode(zip)).version).toBe('2.0.0');
  });

  it('lets the bundled package win over an installed copy of the same id', async () => {
    const id = 'coexist-priority';
    installPluginPackage(packageZip(id, '1.0.0'));
    writeBundled(id, '2.0.0');
    const rows = (await loadInstalledPlugins()).filter((v) => v.id === id);
    expect(rows).toHaveLength(1);
    expect(rows[0].version).toBe('2.0.0');
  });

  it('reserves the ocr- id namespace for app-owned packages', async () => {
    const id = 'ocr-shadow';
    // Refused at install (nothing lands on disk)...
    expect(() => installPluginPackage(packageZip(id, '1.0.0'))).toThrow(/reserved for app-owned packages/);
    // ...and again at load for a package that was already there.
    mkdirSync(pluginsRoot(), { recursive: true });
    writeFileSync(join(pluginsRoot(), `${id}.zip`), packageZip(id, '1.0.0'));
    const view = (await loadInstalledPlugins()).find((v) => v.id === id);
    expect(view?.loaded).toBe(false);
    expect(view?.error ?? '').toMatch(/reserved for app-owned packages/);
  });

  it('refuses an install that would shadow a app-owned package', () => {
    const id = 'coexist-shipped';
    writeBundled(id, '1.0.0');
    expect(() => installPluginPackage(packageZip(id, '1.0.0'))).toThrow(/is an app-owned package/);
  });

  it('tombstones a app-owned package instead of deleting app-owned files', async () => {
    const id = 'coexist-tombstone';
    writeBundled(id, '1.0.0');
    expect((await loadInstalledPlugins()).find((v) => v.id === id)?.loaded).toBe(true);
    // The extraction tree of a tombstoned package is app-owned scratch, not the
    // operator's file: it goes with the tombstone, or the next release gets
    // adopted from a stale tree.
    const unpacked = join(pluginsRoot(), 'unpacked', id);
    expect(existsSync(unpacked)).toBe(true);

    const result = await uninstallPlugin(id);
    expect(result.removed).toEqual([]);
    expect(existsSync(join(pluginsRoot(), 'bundled', `${id}.zip`))).toBe(true);
    expect(existsSync(unpacked)).toBe(false);

    await loadInstalledPlugins();
    const row = listInstalledPlugins().find((v) => v.id === id);
    expect(row?.disabled).toBe(true);
    expect(row?.loaded).toBe(false);
    // Facts come from the package zip: a tombstoned app-owned package is never
    // extracted, so the console must not degrade to a bare `?` row.
    expect(row?.version).toBe('1.0.0');
    // No wire: a dormant row answers no protocol, so the console's wire column
    // must not promise one (the same rule a refused row follows).
    expect(row?.wires).toEqual([]);
  });

  it('an install replaces a stale package of the same id under a free-form name', async () => {
    const id = 'coexist-shadow';
    mkdirSync(pluginsRoot(), { recursive: true });
    // A hand-placed OLDER copy whose file name sorts before the canonical one:
    // discovery takes the first match, so it would shadow the fresh install.
    writeFileSync(join(pluginsRoot(), 'aaa-old.zip'), packageZip(id, '1.0.0'));

    installPluginPackage(packageZip(id, '2.0.0'));
    expect(existsSync(join(pluginsRoot(), 'aaa-old.zip'))).toBe(false);

    const rows = (await loadInstalledPlugins()).filter((v) => v.id === id);
    expect(rows).toHaveLength(1);
    expect(rows[0].version).toBe('2.0.0');
  });

  it('never lets an unidentifiable file name steer the unpacker', async () => {
    // Regression: the id of a package whose manifest is unreadable used to fall
    // back to the FILE-NAME STEM unchecked, so a file named `...zip` (stem `..`)
    // pointed ensureUnpacked's recursive delete at the plugins ROOT itself —
    // wiping every package the operator had installed.
    const root = pluginsRoot();
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'survivor.zip'), packageZip('coexist-survivor', '1.0.0'));
    writeFileSync(
      join(root, '...zip'),
      bareZip('broken', { id: 'broken', name: 'broken', version: '1.0.0', type: 'model-service', wires: ['broken'] })
    );
    try {
      const views = await loadInstalledPlugins();
      // Nothing was deleted, and the unidentifiable file never became a row.
      expect(existsSync(join(root, 'survivor.zip'))).toBe(true);
      expect(existsSync(join(root, '...zip'))).toBe(true);
      expect(views.find((v) => v.id === '..')).toBeUndefined();
      expect(views.find((v) => v.id === 'coexist-survivor')?.loaded).toBe(true);
    } finally {
      rmSync(join(root, '...zip'), { force: true });
      rmSync(join(root, 'survivor.zip'), { force: true });
      rmSync(join(root, 'unpacked', 'coexist-survivor'), { recursive: true, force: true });
    }
  });

  it('rejects a path-shaped manifest id without touching the filesystem', () => {
    // Regression: the id addresses `<pluginsRoot>/<id>.zip` and
    // `<pluginsRoot>/unpacked/<id>/`, so a traversing id used to WRITE (and
    // recursively DELETE) outside the plugins root. The manifest validator is
    // the single chokepoint — install refuses before any path is built.
    const id = '../../coexist-escape';
    const outsideFile = join(pluginsRoot(), '..', 'coexist-escape.zip');
    // Where the recursive delete used to point (plugins/unpacked/../../coexist-escape).
    const outsideDir = join(pluginsRoot(), '..', 'coexist-escape');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'keep.txt'), 'keep');
    try {
      expect(() => installPluginPackage(packageZip(id, '1.0.0'))).toThrow(/must be a lowercase slug/);
      expect(existsSync(outsideFile)).toBe(false);
      expect(existsSync(join(outsideDir, 'keep.txt'))).toBe(true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('rejects a legacy package without apiVersion, with a single error prefix', () => {
    const id = 'coexist-legacy';
    const zip = bareZip(id, { id, name: id, version: '1.0.0', type: 'model-service', wires: [id] });
    let message = '';
    try {
      installPluginPackage(zip);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/apiVersion must be a positive integer/);
    expect(message.match(/invalid plugin\.json/g)).toHaveLength(1);
  });

  it('a refused override leaves the uninstall tombstone intact', async () => {
    const id = 'coexist-shipped';
    writeBundled(id, '1.0.0');
    await uninstallPlugin(id); // tombstone (app-owned files stay)
    expect(readDisabledLedger()).toContain(id);

    // The operator's next move is exactly the refused one: install a copy.
    // The refusal must not clear the tombstone on its way out.
    expect(() => installPluginPackage(packageZip(id, '1.0.0'))).toThrow(/is an app-owned package/);
    expect(readDisabledLedger()).toContain(id);
    await loadInstalledPlugins();
    expect(listInstalledPlugins().find((v) => v.id === id)?.disabled).toBe(true);
  });

  it('a app-owned package with a free-form file name is still app-owned', async () => {
    const id = 'coexist-shipped';
    writeBundled(id, '4.2.0', `official-${id}-v4.zip`);

    // Ownership is decided by the MANIFEST id, not by the file name.
    expect(() => installPluginPackage(packageZip(id, '1.0.0'))).toThrow(/is an app-owned package/);

    // Export follows the loader's precedence, so the download is the copy the
    // host would actually run.
    const zip = await pluginPackageZip(id);
    expect(zip).toBeDefined();
    const manifest = JSON.parse(new TextDecoder().decode(unzipSync(zip as Uint8Array)['plugin.json'])) as {
      version: string;
    };
    expect(manifest.version).toBe('4.2.0');

    // Same id-based lookup decides that uninstall is a TOMBSTONE.
    const result = await uninstallPlugin(id);
    expect(result.removed).toEqual([]);
    expect(existsSync(join(pluginsRoot(), 'bundled', `official-${id}-v4.zip`))).toBe(true);
    expect(readDisabledLedger()).toContain(id);
  });

  it('refuses the ocr- id namespace at install, not only at load', () => {
    expect(() => installPluginPackage(packageZip('ocr-shadow', '1.0.0'))).toThrow(/reserved for app-owned packages/);
    expect(existsSync(join(pluginsRoot(), 'ocr-shadow.zip'))).toBe(false);
  });

  it('does not duplicate an id when the app-owned copy is incompatible', async () => {
    const id = 'coexist-broken-bundled';
    // App-owned copy is unloadable (other contract version); the operator copy
    // is fine. The app-owned copy still OWNS the id: one row, no silent pickup.
    mkdirSync(join(pluginsRoot(), 'bundled'), { recursive: true });
    writeFileSync(join(pluginsRoot(), 'bundled', `official-${id}.zip`), packageZip(id, '9.9.9', SUPPORTED_PLUGIN_API + 1));
    // The operator copy predates the app-owned one (an install would be
    // refused), so it can only get here as a file that is already on disk.
    mkdirSync(pluginsRoot(), { recursive: true });
    writeFileSync(join(pluginsRoot(), `${id}.zip`), packageZip(id, '1.0.0'));

    // The app-owned copy OWNS the id even while refused, so the console lists
    // exactly one row for it and the operator copy stays unloaded.
    const live = (await loadInstalledPlugins()).filter((v) => v.id === id);
    expect(live).toHaveLength(0);
    const rows = listInstalledPlugins().filter((v) => v.id === id);
    expect(rows).toHaveLength(1);
    expect(rows[0].loaded).toBe(false);
    expect(rows[0].disabled).toBe(true);
    expect(rows[0].version).toBe('9.9.9');
    expect(rows[0].error ?? '').toMatch(TOO_NEW);
  });

  it('lets a packaged plugin resolve its shipped assets through host.pluginDir()', async () => {
    const id = 'coexist-assets';
    // A source layout that a flattened bundle destroys: the reader lives in
    // `common/` while the data file lives at the plugin root. Only the host
    // knows that root once `common/` no longer exists in the package.
    const src = mkdtempSync(join(tmpdir(), 'ocr-asset-plugin-'));
    try {
      mkdirSync(join(src, 'common'), { recursive: true });
      mkdirSync(join(src, 'data'), { recursive: true });
      writeFileSync(join(src, 'plugin.json'), JSON.stringify({ id, name: id, version: '1.0.0', apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: [id] }));
      writeFileSync(
        join(src, 'index.ts'),
        "import { readMarker } from './common/reader.js';\n" +
          'export function createPlugin(host: any) {\n' +
          '  return { marker: readMarker(host), createProvider() { return {}; } };\n' +
          '}\n'
      );
      writeFileSync(
        join(src, 'common', 'reader.ts'),
        "import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\n" +
          "export function readMarker(host: { pluginDir(): string }): string {\n" +
          "  return readFileSync(join(host.pluginDir(), 'data', 'marker.txt'), 'utf8').trim();\n" +
          '}\n'
      );
      writeFileSync(join(src, 'data', 'marker.txt'), 'asset-ok');

      const { id: installed } = installPluginPackage(await bundlePluginDir(src));
      expect(installed).toBe(id);
      const views = await loadInstalledPlugins();
      expect(views.find((v) => v.id === id)?.loaded).toBe(true);
      // The loader hands the unpacked package root to the plugin.
      const plugin = getModelServicePlugin(id) as unknown as { marker?: string } | undefined;
      expect(plugin?.marker).toBe('asset-ok');
    } finally {
      rmSync(src, { recursive: true, force: true });
    }
  });

  it('carries the manifest changelog into every console row state', async () => {
    const id = 'coexist-changelog';
    const changelog = [
      { version: '1.2.0', date: '2026-11-23', notes: { 'en-US': '- Notes', 'zh-CN': '- 说明' } },
      { version: '1.0.0', notes: '- First release' },
    ];
    const manifest = { id, name: 'Changelog', version: '1.2.0', apiVersion: SUPPORTED_PLUGIN_API, type: 'model-service', wires: [id], changelog };
    installPluginPackage(bareZip(id, manifest));
    expect((await loadInstalledPlugins()).find((v) => v.id === id)?.changelog).toEqual(changelog);

    // A disabled package is never imported; its facts still come from the
    // manifest, changelog included.
    await setPluginDisabled(id, true);
    await loadInstalledPlugins();
    expect(listInstalledPlugins().find((v) => v.id === id)?.changelog).toEqual(changelog);

    // A package that fails to load keeps the history its manifest declares —
    // it is part of the broken row's identity, read straight from the zip.
    const brokenId = 'coexist-changelog-broken';
    installPluginPackage(
      zipSync({
        'plugin.json': strToU8(JSON.stringify({ ...manifest, id: brokenId, name: brokenId, wires: [brokenId] })),
        'index.js': strToU8('throw new Error("boom")'),
      })
    );
    const failed = (await loadInstalledPlugins()).find((v) => v.id === brokenId);
    expect(failed?.loaded).toBe(false);
    expect(failed?.changelog).toEqual(changelog);
  });
});

describe('install → uninstall lifecycle', () => {
  const ID = 'life-cycle';
  const PROVIDER = 'life-cycle-provider';

  /** A package whose manifest declares one preset provider. */
  function presetPackage(version = '1.0.0', extra: Record<string, unknown> = {}): Uint8Array {
    return zipSync({
      'plugin.json': strToU8(
        JSON.stringify({
          id: ID,
          name: 'Life Cycle',
          version,
          apiVersion: SUPPORTED_PLUGIN_API,
          type: 'model-service',
          wires: [ID],
          configSchema: [{ key: 'greeting', type: 'string', label: 'Greeting', default: 'hi' }],
          presets: [
            {
              presetId: 'life-cycle-preset',
              providerId: PROVIDER,
              protocol: '@ai-sdk/openai-compatible',
              baseUrl: 'https://example.invalid/v1',
              displayName: 'Life Cycle',
            },
          ],
          ...extra,
        })
      ),
      'index.js': strToU8('export function createPlugin() { return { createProvider() {} }; }'),
      'package.json': strToU8(JSON.stringify({ type: 'module' })),
    });
  }

  /** Same manifest, but the entry REPORTS the version it was built from — the
   *  only way to prove the module cache was busted on re-install. */
  function codePackage(marker: string): Uint8Array {
    const zip = unzipSync(presetPackage(marker));
    zip['index.js'] = strToU8(
      `export function createPlugin() { return { createProvider() { return { name: ${JSON.stringify(marker)} }; } }; }`
    );
    return zipSync(Object.fromEntries(Object.entries(zip).map(([name, data]) => [name, [data, { mtime: new Date('2000-01-01T00:00:00Z') }]])));
  }

  const defOf = (pid: string) => readProviderDefsFile()?.providers?.[pid] as Record<string, unknown> | undefined;

  afterEach(async () => {
    rmSync(join(pluginsRoot(), `${ID}.zip`), { force: true });
    rmSync(join(pluginsRoot(), 'unpacked', ID), { recursive: true, force: true });
    rmSync(join(pluginsRoot(), 'config', `${ID}.json`), { force: true });
    await setPluginDisabled(ID, false);
    // the "operator edited the def" case intentionally leaves it behind, so the
    // next case must not inherit it
    for (const pid of [PROVIDER, 'life-cycle-keep', 'life-cycle-drop']) if (defOf(pid)) deleteProviderDef(pid);
  });

  it('uninstalls the preset provider it registered, not just the files', async () => {
    // Regression: the "is this def still non-empty?" heuristic counted the
    // plugin's OWN `name`/`settings` as an operator edit, so EVERY preset
    // provider survived uninstall (and kept showing up in the catalog with no
    // plugin behind it). The ledger now records what the plugin wrote and
    // deletes the def only while it still matches.
    installPluginPackage(presetPackage());
    await loadInstalledPlugins();
    expect(await syncPluginPresets()).toEqual([PROVIDER]);
    expect(defOf(PROVIDER)).toBeDefined();

    const result = await uninstallPlugin(ID);
    expect(result.providersRemoved).toEqual([PROVIDER]);
    expect(defOf(PROVIDER)).toBeUndefined();
    expect(pluginProviderOrigins()[PROVIDER]).toBeUndefined();
  });

  it('leaves a provider the operator has since edited alone', async () => {
    installPluginPackage(presetPackage());
    await loadInstalledPlugins();
    await syncPluginPresets();

    // The operator tweaks the def (own baseURL): it is theirs now.
    const defs = readProviderDefsFile()!;
    const node = defs.providers[PROVIDER] as Record<string, unknown>;
    node.settings = { ...(node.settings as Record<string, unknown> | undefined), baseURL: 'https://operator.invalid/v1' };
    writeProviderDefs(defs.providers);

    const result = await uninstallPlugin(ID);
    expect(result.providersRemoved).toEqual([]);
    expect(defOf(PROVIDER)).toMatchObject({ settings: { baseURL: 'https://operator.invalid/v1' } });
  });
  it('takes a preset id back from a bare protocol-only stub', async () => {
    // Regression: the boot credential-bind sweep writes a BARE node for every
    // store-backed provider (`{"protocols":["openai-chat"]}` — the DEFAULT
    // fallback). That machine-written stub blocked the preset registration
    // forever, and the provider then resolved to a core wire with no web-login
    // capability ("provider 'workbuddy' is not on a plugin wire…"). A stub is
    // not operator state: the preset overwrites it.
    writeProviderDefs({ [PROVIDER]: { protocols: ['openai-chat'] } });
    installPluginPackage(presetPackage());
    await loadInstalledPlugins();
    expect(await syncPluginPresets()).toContain(PROVIDER);
    expect(defOf(PROVIDER)).toMatchObject({ name: 'Life Cycle', protocols: ['openai-chat'], settings: { baseURL: 'https://example.invalid/v1' } });
    // uninstall still cleans up the def it (re)wrote.
    const result = await uninstallPlugin(ID);
    expect(result.providersRemoved).toEqual([PROVIDER]);
    expect(defOf(PROVIDER)).toBeUndefined();
  });

  it('takes a preset id back when a def we wrote drifts to a bare core-wire stub', async () => {
    // Regression for the sibling of the test above: once a def is in the
    // registration ledger, a LATER rewrite to the boot bind sweep's bare
    // `{"protocols":["openai-chat"]}` stub used to be skipped forever because
    // the ledger branch was consulted before the bare-stub rule. The provider
    // then stayed on a core wire and every web-login click answered
    // "provider '<id>' is not on a plugin wire with a web-login capability".
    const wire = 'life-cycle-wire';
    const pluginWirePackage = (): Uint8Array =>
      zipSync({
        'plugin.json': strToU8(
          JSON.stringify({
            id: ID,
            name: 'Life Cycle',
            version: '1.0.0',
            apiVersion: SUPPORTED_PLUGIN_API,
            type: 'model-service',
            wires: [wire],
            presets: [
              { presetId: 'life-cycle-preset', providerId: PROVIDER, protocol: wire, baseUrl: 'https://example.invalid/v1', displayName: 'Life Cycle' },
            ],
          })
        ),
        'index.js': strToU8('export function createPlugin() { return { createProvider() {} }; }'),
        'package.json': strToU8(JSON.stringify({ type: 'module' })),
      });

    installPluginPackage(pluginWirePackage());
    await loadInstalledPlugins();
    expect(await syncPluginPresets()).toEqual([PROVIDER]);
    expect(defOf(PROVIDER)?.protocols).toEqual([wire]);

    // A later boot bind sweep replaces the node we wrote with a bare stub.
    writeProviderDefs({ ...(readProviderDefsFile()?.providers ?? {}), [PROVIDER]: { protocols: ['openai-chat'] } });

    expect(await syncPluginPresets()).toContain(PROVIDER);
    expect(defOf(PROVIDER)).toMatchObject({
      name: 'Life Cycle',
      protocols: [wire],
      settings: { baseURL: 'https://example.invalid/v1' },
    });
  });

  it('leaves NOTHING behind on uninstall (settings kept unless asked)', async () => {
    installPluginPackage(presetPackage('1.0.0', { state: [`plugins/${ID}-state.json`] }));
    await loadInstalledPlugins();
    await syncPluginPresets();
    await applyPluginConfig(ID, { greeting: 'set-before-uninstall' });
    const configFile = join(pluginsRoot(), 'config', `${ID}.json`);
    expect(existsSync(configFile)).toBe(true);
    // A declared artifact plus the console-owned traffic feed (which the package
    // never declares — the console writes it).
    const stateFile = join(getOcrHomeDir(), 'plugins', `${ID}-state.json`);
    writeFileSync(stateFile, '{"session":"stale"}');
    const feedDir = join(getOcrHomeDir(), 'plugins', 'traffic', ID);
    mkdirSync(feedDir, { recursive: true });
    writeFileSync(join(feedDir, '2026-01-01.jsonl'), '{}');

    const result = await uninstallPlugin(ID);
    await loadInstalledPlugins();

    // every artifact named in the response is gone
    expect(result.removed.some((f) => f.endsWith(`${ID}.zip`))).toBe(true);
    expect(result.removed.some((f) => f.endsWith(join('unpacked', ID)))).toBe(true);
    expect(existsSync(join(pluginsRoot(), `${ID}.zip`))).toBe(false);
    expect(existsSync(join(pluginsRoot(), 'unpacked', ID))).toBe(false);
    // declared state + the feed go: a reinstall must not inherit a stale token
    // file or last month's traffic.
    expect(existsSync(stateFile)).toBe(false);
    expect(existsSync(feedDir)).toBe(false);
    expect(defOf(PROVIDER)).toBeUndefined();
    // The SETTINGS survive by default — that is what makes a reinstall resume
    // the operator's values instead of the manifest defaults.
    expect(existsSync(configFile)).toBe(true);
    expect(result.kept).toContain(configFile);
  });

  it('keeps a shared declared state path another loaded plugin still declares', async () => {
    // Every gateway hook writes its launcher into the SAME `plugins/clients`
    // dir (a package cannot name a sibling's `<id>-` file), so two plugins
    // declaring it is the ordinary case. Uninstalling one must NOT delete the
    // shared dir that the survivor still depends on.
    const share = 'plugins/clients';
    const sharedDir = join(getOcrHomeDir(), 'plugins', 'clients');
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, 'life-cycle-share-a-launch.cmd'), 'x');
    writeFileSync(join(sharedDir, 'life-cycle-share-b-launch.cmd'), 'x');
    for (const pid of ['life-cycle-share-a', 'life-cycle-share-b']) {
      installPluginPackage(zipSync({
        'plugin.json': strToU8(JSON.stringify({
          id: pid, name: pid, version: '1.0.0', apiVersion: SUPPORTED_PLUGIN_API,
          type: 'model-service', wires: [pid], state: [share],
        })),
        'index.js': strToU8('export function createPlugin() { return { createProvider() {} }; }'),
      }));
    }
    await loadInstalledPlugins();

    // Remove only A; B is still loaded and still declares the shared dir.
    const result = await uninstallPlugin('life-cycle-share-a');
    expect(result.removed).not.toContain(sharedDir);
    expect(result.kept).toContain(sharedDir);
    // The survivor's launcher (and the shared dir itself) are intact.
    expect(existsSync(sharedDir)).toBe(true);
    expect(existsSync(join(sharedDir, 'life-cycle-share-b-launch.cmd'))).toBe(true);

    // The real caller reloads after uninstall, so A leaves the loaded set.
    await loadInstalledPlugins();

    // Now B is the last holder: uninstalling it DOES sweep the shared path.
    const last = await uninstallPlugin('life-cycle-share-b');
    expect(last.removed).toContain(sharedDir);
    expect(existsSync(sharedDir)).toBe(false);
  });

  it('purges the settings artifact only when the operator asks', async () => {
    installPluginPackage(presetPackage('1.0.0'));
    await loadInstalledPlugins();
    await applyPluginConfig(ID, { greeting: 'set-before-purge' });
    const configFile = join(pluginsRoot(), 'config', `${ID}.json`);
    expect(existsSync(configFile)).toBe(true);

    const result = await uninstallPlugin(ID, { purgeConfig: true });
    expect(result.removed).toContain(configFile);
    expect(result.kept).not.toContain(configFile);
    expect(existsSync(configFile)).toBe(false);
    // No empty `plugins/config/` left either.
    expect(existsSync(join(pluginsRoot(), 'config'))).toBe(false);
  });

  it('rejects a state path that would reach outside the OCR home', async () => {
    // The packager refuses these, and the sweep re-guards the same rule, so a
    // hand-placed zip cannot delete anything core owns.
    for (const bad of ['../outside.json', '/etc/passwd', 'C:/Windows/x', 'plugins', 'plugins/config', 'team-other/x.json']) {
      expect(
        () => installPluginPackage(presetPackage('1.0.0', { state: [bad] })),
        bad
      ).toThrow(/state entry/);
    }
  });

  it('UPGRADES by installing over the top — config and providers survive', async () => {
    // The upgrade path is install-over-the-top, NOT uninstall → install: that
    // is why uninstall is allowed to be a clean sweep.
    installPluginPackage(presetPackage('1.0.0'));
    await loadInstalledPlugins();
    await syncPluginPresets();
    await applyPluginConfig(ID, { greeting: 'kept-across-upgrade' });

    installPluginPackage(presetPackage('2.0.0'));
    await loadInstalledPlugins();
    await syncPluginPresets();

    expect(listInstalledPlugins().find((v) => v.id === ID)?.version).toBe('2.0.0');
    const { getPluginConfig } = await import('../../src/plugins/host.js');
    expect(getPluginConfig(ID).values).toMatchObject({ greeting: 'kept-across-upgrade' });
    expect(defOf(PROVIDER)).toBeDefined();
  });

  it('a re-install AFTER uninstall resumes the settings (that is the default)', async () => {
    // Uninstall keeps `config/<id>.json` on purpose: a reinstall is how a plugin
    // is restored or upgraded, and landing on the manifest defaults would
    // silently discard the operator's values. The explicit clean slate is
    // `purgeConfig`, covered by its own case.
    installPluginPackage(presetPackage('1.0.0'));
    await loadInstalledPlugins();
    await applyPluginConfig(ID, { greeting: 'kept-across-reinstall' });
    await uninstallPlugin(ID);
    await loadInstalledPlugins();

    installPluginPackage(presetPackage('1.0.0'));
    await loadInstalledPlugins();
    const { getPluginConfig } = await import('../../src/plugins/host.js');
    expect(getPluginConfig(ID).values).toMatchObject({ greeting: 'kept-across-reinstall' });
  });

  it('a re-install AFTER a purging uninstall starts from the manifest defaults', async () => {
    installPluginPackage(presetPackage('1.0.0'));
    await loadInstalledPlugins();
    await applyPluginConfig(ID, { greeting: 'gone-with-the-purge' });
    await uninstallPlugin(ID, { purgeConfig: true });
    await loadInstalledPlugins();

    installPluginPackage(presetPackage('1.0.0'));
    await loadInstalledPlugins();
    const { getPluginConfig } = await import('../../src/plugins/host.js');
    expect(getPluginConfig(ID).values).toMatchObject({ greeting: 'hi' }); // the default
  });

  /** A package with an ARBITRARY preset set and asset set — the upgrade cases
   *  need v1 and v2 to differ in BOTH. */
  function versionedPackage(version: string, providerIds: string[], assets: Record<string, string>): Uint8Array {
    return zipSync({
      'plugin.json': strToU8(
        JSON.stringify({
          id: ID,
          name: 'Life Cycle',
          version,
          apiVersion: SUPPORTED_PLUGIN_API,
          type: 'model-service',
          wires: [ID],
          presets: providerIds.map((pid) => ({
            presetId: `${pid}-preset`,
            providerId: pid,
            protocol: '@ai-sdk/openai-compatible',
            baseUrl: `https://${pid}.invalid/v1`,
            displayName: pid,
          })),
        })
      ),
      'index.js': strToU8('export function createPlugin() { return { createProvider() {} }; }'),
      'package.json': strToU8(JSON.stringify({ type: 'module' })),
      ...Object.fromEntries(Object.entries(assets).map(([name, body]) => [name, strToU8(body)])),
    });
  }

  it('an UPGRADE retires what the new version no longer ships', async () => {
    // The upgrade is an install OVER the same id. Nothing may survive from the
    // replaced version: not a dropped ASSET (the unpacked tree is rebuilt, never
    // merged) and not a dropped PRESET provider (its def would otherwise back a
    // provider no plugin declares any more).
    installPluginPackage(
      versionedPackage('1.0.0', ['life-cycle-keep', 'life-cycle-drop'], {
        'assets/only-in-v1.txt': 'old',
        'assets/shared.txt': 'v1',
      })
    );
    await loadInstalledPlugins();
    await syncPluginPresets();
    expect(defOf('life-cycle-drop')).toBeDefined();
    expect(existsSync(join(pluginsRoot(), 'unpacked', ID, 'assets', 'only-in-v1.txt'))).toBe(true);

    installPluginPackage(versionedPackage('2.0.0', ['life-cycle-keep'], { 'assets/shared.txt': 'v2' }));
    await loadInstalledPlugins();
    await syncPluginPresets();

    // files: rebuilt, not merged
    expect(existsSync(join(pluginsRoot(), 'unpacked', ID, 'assets', 'only-in-v1.txt'))).toBe(false);
    expect(readFileSync(join(pluginsRoot(), 'unpacked', ID, 'assets', 'shared.txt'), 'utf8')).toBe('v2');
    // presets: the dropped one is gone, the kept one stays, the ledger is trimmed
    expect(defOf('life-cycle-drop')).toBeUndefined();
    expect(defOf('life-cycle-keep')).toBeDefined();
    expect(pluginProviderOrigins()['life-cycle-drop']).toBeUndefined();
    const ledger = JSON.parse(readFileSync(join(pluginsRoot(), 'registrations.json'), 'utf8')) as Record<
      string,
      { providers: string[] }
    >;
    expect(ledger[ID].providers).toEqual(['life-cycle-keep']);
  });

  it('an UPGRADE keeps a retired preset the operator had edited', async () => {
    installPluginPackage(versionedPackage('1.0.0', ['life-cycle-keep', 'life-cycle-drop'], {}));
    await loadInstalledPlugins();
    await syncPluginPresets();

    // The operator made the dropped preset theirs before the upgrade.
    const defs = readProviderDefsFile()!;
    const node = defs.providers['life-cycle-drop'] as Record<string, unknown>;
    node.settings = { ...(node.settings as Record<string, unknown> | undefined), baseURL: 'https://mine.invalid/v1' };
    writeProviderDefs(defs.providers);

    installPluginPackage(versionedPackage('2.0.0', ['life-cycle-keep'], {}));
    await loadInstalledPlugins();
    await syncPluginPresets();

    // Retired by the plugin, but operator-owned: never destroyed by an upgrade.
    expect(defOf('life-cycle-drop')).toMatchObject({ settings: { baseURL: 'https://mine.invalid/v1' } });
    expect(pluginProviderOrigins()['life-cycle-drop']).toBeUndefined(); // ...and no longer claimed
  });

  it('reloads without a restart: fresh code, and a disabled plugin comes back enabled', async () => {
    installPluginPackage(codePackage('V1'));
    await loadInstalledPlugins();
    const v1 = getModelServicePlugin(ID) as unknown as { createProvider: () => { name?: string } };
    expect(v1.createProvider()?.name).toBe('V1');

    // (a) install over the running copy: the NEW module must be imported, not
    // the cached one (the unpacked dir is re-extracted, so its mtime changes).
    installPluginPackage(codePackage('V2'));
    await loadInstalledPlugins();
    const v2 = getModelServicePlugin(ID) as unknown as { createProvider: () => { name?: string } };
    expect(v2.createProvider()?.name).toBe('V2');

    // (b) a DISABLED plugin is enabled by an explicit install (intent to use).
    await setPluginDisabled(ID, true);
    await loadInstalledPlugins();
    expect(listInstalledPlugins().find((v) => v.id === ID)?.loaded).toBe(false);
    installPluginPackage(codePackage('V3'));
    await loadInstalledPlugins();
    const row = listInstalledPlugins().find((v) => v.id === ID);
    expect(row?.disabled).toBeUndefined();
    expect(row?.loaded).toBe(true);
    const v3 = getModelServicePlugin(ID) as unknown as { createProvider: () => { name?: string } };
    expect(v3.createProvider()?.name).toBe('V3');
  });
});
describe('preset registration: wire repair, protocol guard, ledger hygiene', () => {
  const ID = 'wire-repair';
  const PROVIDER = 'wire-repair-provider';

  /** One preset on the plugin's own (plugin-claimed) wire. */
  function repairPackage(protocol = ID): Uint8Array {
    return zipSync({
      'plugin.json': strToU8(
        JSON.stringify({
          id: ID,
          name: 'Wire Repair',
          version: '1.0.0',
          apiVersion: SUPPORTED_PLUGIN_API,
          type: 'model-service',
          wires: [ID],
          presets: [{ presetId: 'wire-repair-preset', providerId: PROVIDER, protocol, baseUrl: 'https://preset.invalid/v1', displayName: 'Wire Repair' }],
        })
      ),
      'index.js': strToU8('export function createPlugin() { return { createProvider() {} }; }'),
      'package.json': strToU8(JSON.stringify({ type: 'module' })),
    });
  }

  afterEach(async () => {
    rmSync(join(pluginsRoot(), `${ID}.zip`), { force: true });
    rmSync(join(pluginsRoot(), 'unpacked', ID), { recursive: true, force: true });
    rmSync(join(pluginsRoot(), 'config', `${ID}.json`), { force: true });
    await setPluginDisabled(ID, false);
    if (defOf(PROVIDER)) deleteProviderDef(PROVIDER);
  });

  it('rewrites ONLY the routing slot of a def stuck on an unroutable wire', async () => {
    // An older plugin generation wrote the preset with the opencode SDK package
    // (`@opencode/ai/providers/…`); the current core refuses that spelling, so
    // the def could never reach an executor.
    writeProviderDefs({
      [PROVIDER]: {
        name: 'Operator Name',
        package: '@opencode/ai/providers/wire-repair',
        settings: { baseURL: 'https://keep.invalid/v1' },
        headers: { 'X-Keep': '1' },
        models: { keep: { name: 'Keep' } },
      },
    });
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();

    expect(await syncPluginPresets()).toContain(PROVIDER);
    expect(defOf(PROVIDER)).toMatchObject({
      name: 'Operator Name',
      protocols: [ID],
      settings: { baseURL: 'https://keep.invalid/v1' },
      headers: { 'X-Keep': '1' },
      models: { keep: { name: 'Keep' } },
    });
  });

  it('repairs a plugin-written def that drifted back to an unroutable spelling', async () => {
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();
    await syncPluginPresets();
    expect(defOf(PROVIDER)?.protocols).toEqual([ID]);

    const defs = readProviderDefsFile()!;
    (defs.providers[PROVIDER] as Record<string, unknown>).protocols = ['azure'];
    writeProviderDefs(defs.providers);

    expect(await syncPluginPresets()).toContain(PROVIDER);
    expect(defOf(PROVIDER)?.protocols).toEqual([ID]);
  });

  it('repairs a preset def the client-compatible fallback downgraded at the preset endpoint', async () => {
    // The materializer writes `openai-chat` into the client copy of a plugin
    // wire (no SDK package exists for it); the one-shot boot import reads that
    // copy back as truth, so the def routes but has no executor and the console
    // answers "not on a plugin wire with a web-login capability". Same endpoint
    // as the preset = same provider, so the preset's wire wins.
    writeProviderDefs({
      [PROVIDER]: {
        name: 'Operator Name',
        protocols: ['openai-chat'],
        settings: { baseURL: 'https://preset.invalid/v1' },
        models: { keep: { name: 'Keep' } },
      },
    });
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();

    expect(await syncPluginPresets()).toContain(PROVIDER);
    expect(defOf(PROVIDER)).toMatchObject({
      name: 'Operator Name',
      protocols: [ID],
      settings: { baseURL: 'https://preset.invalid/v1' },
      models: { keep: { name: 'Keep' } },
    });
  });

  it('heals the materializer→import round trip for a plugin-wire provider', async () => {
    // End-to-end regression: the client copy of a plugin wire necessarily says
    // `openai-compatible` (no SDK package exists), and an EMPTY book seeded by
    // the boot import reads that copy back as `openai-chat`. The import runs
    // before plugins load, so the preset pass is the one place that can restore
    // the authored wire.
    writeProviderDefs({
      [PROVIDER]: {
        name: 'Operator Name',
        protocols: [ID],
        settings: { baseURL: 'https://preset.invalid/v1' },
        models: { keep: { name: 'Keep' } },
      },
    });
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();
    await syncPluginPresets();
    materializeDefs(resolveDefaultPaths());

    // A fresh install on a machine that already used the client: the book is
    // empty and the boot import seeds it from the materialized copy.
    writeProviderDefs({});
    expect(importProviderDefsFromClient({ paths: resolveDefaultPaths() }).imported).toBe(1);
    expect(defOf(PROVIDER)?.protocols).toEqual(['openai-chat']); // the lossy hop, pinned

    expect(await syncPluginPresets()).toContain(PROVIDER);
    expect(defOf(PROVIDER)).toMatchObject({
      name: 'Operator Name',
      protocols: [ID],
      settings: { baseURL: 'https://preset.invalid/v1' },
      models: { keep: { name: 'Keep' } },
    });
  });

  it('never overwrites a def that already routes (operator endpoint wins)', async () => {
    writeProviderDefs({
      [PROVIDER]: { name: 'Mine', package: 'openai-chat', settings: { baseURL: 'https://mine.invalid/v1' } },
    });
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();

    expect(await syncPluginPresets()).not.toContain(PROVIDER);
    expect(defOf(PROVIDER)).toMatchObject({ protocols: ['openai-chat'], settings: { baseURL: 'https://mine.invalid/v1' } });
  });

  it('refuses a preset protocol that is not an OCR protocol id', async () => {
    // Older manifests carried the client SDK package; writing it verbatim is
    // what poisons providers.json, so a manifest this old registers nothing.
    installPluginPackage(repairPackage('@opencode/ai/providers/wire-repair'));
    await loadInstalledPlugins();

    expect(await syncPluginPresets()).not.toContain(PROVIDER);
    expect(defOf(PROVIDER)).toBeUndefined();
  });

  it('drops a ledger row whose plugin no longer exists, and keeps a failed package row', async () => {
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();
    await syncPluginPresets();
    const ledgerPath = join(pluginsRoot(), 'registrations.json');
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
    ledger['ghost-plugin'] = { providers: ['ghost-provider'] };
    writeFileSync(ledgerPath, JSON.stringify(ledger));

    expect(await syncPluginPresets()).toEqual([]); // the preset is already registered
    const after = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
    expect(after['ghost-plugin']).toBeUndefined();
    expect(after[ID]).toBeDefined();

    // A BROKEN upgrade still owns its row: the package is on disk (so uninstall
    // must be able to remove the defs it registered), it just cannot load.
    const broken = unzipSync(repairPackage());
    broken['index.js'] = strToU8('throw new Error("boom")');
    installPluginPackage(zipSync(broken));
    await loadInstalledPlugins();
    expect(listInstalledPlugins().find((v) => v.id === ID)?.loaded).toBe(false);
    await syncPluginPresets();
    const brokenLedger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as Record<string, unknown>;
    expect(brokenLedger[ID]).toBeDefined();
  });

  it('uninstall removes a preset def that drifted (auto-pulled models)', async () => {
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();
    await syncPluginPresets();
    // Connecting a preset provider auto-pulls its models into the def; the node
    // no longer matches the registration snapshot, but without the plugin there
    // is no executor for its wire — the def is dead state, so uninstall owns it.
    const defs = readProviderDefsFile()!;
    (defs.providers[PROVIDER] as Record<string, unknown>).models = { pulled: { name: 'Pulled' } };
    writeProviderDefs(defs.providers);

    expect((await uninstallPlugin(ID)).providersRemoved).toContain(PROVIDER);
    expect(defOf(PROVIDER)).toBeUndefined();
  });

  it('uninstall keeps a def the operator repointed to a routable wire', async () => {
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();
    await syncPluginPresets();
    const defs = readProviderDefsFile()!;
    defs.providers[PROVIDER] = { name: 'Mine', package: 'openai-chat', settings: { baseURL: 'https://mine.invalid/v1' } };
    writeProviderDefs(defs.providers);

    expect((await uninstallPlugin(ID)).providersRemoved).not.toContain(PROVIDER);
    expect(defOf(PROVIDER)).toMatchObject({ protocols: ['openai-chat'], settings: { baseURL: 'https://mine.invalid/v1' } });
  });

  it('a deleted provider is not resurrected while the plugin is still installed', async () => {
    installPluginPackage(repairPackage());
    await loadInstalledPlugins();
    await syncPluginPresets();
    expect(defOf(PROVIDER)).toBeDefined();

    // What the console delete route does: remove the def, tombstone its id.
    deleteProviderDef(PROVIDER);
    forgetProviderRegistration(PROVIDER);
    // ANY plugin install/reload re-runs registration for every plugin; the
    // tombstone is the only thing that keeps the operator's delete honest.
    expect(await syncPluginPresets()).toEqual([]);
    expect(defOf(PROVIDER)).toBeUndefined();
    // The DEF stays deleted, but the installed plugin still catalogs the preset
    // row, so the origin filter keeps finding it (pluginProviderOrigins).
    expect(pluginProviderOrigins()[PROVIDER]).toBe(ID);

    // An explicit connect (the web-login button) is intent the other way: it
    // materializes the preset again and lifts the tombstone.
    expect(await ensurePresetProvider(PROVIDER)).toBe(true);
    expect(defOf(PROVIDER)?.protocols).toEqual([ID]);
    await syncPluginPresets();
    expect(pluginProviderOrigins()[PROVIDER]).toBe(ID);
  });
});
