/**
 * Operator-added mirror presets (`hfEndpointPresets`).
 *
 * The settings page renders one probe/apply row per saved mirror beside the
 * two built-in presets. Each row carries a URL and the short chip label the
 * add dialog collected (≤10 characters — the built-ins have regional badges
 * instead, custom rows have no built-in identity). The list is PICKER data:
 * it must round-trip, refuse anything that is not an HTTP(S) base URL or a
 * label the row cannot paint, never change the effective mirror, and be
 * cleaned on READ — `local-settings.json` is operator-editable, and a
 * hand-written junk row must not reach the picker.
 */
import '../helpers/sandbox-home.js';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { loadStrataTestBoot, strataPluginAvailable } from '../helpers/strata-plugin.js';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerLocalModelRoutes } from '../../src/routes/local-models.js';
import {
  HF_MIRROR_PRESETS_MAX,
  HF_MIRROR_PRESET_LABEL_MAX,
  localSettingsFile,
  readLocalModelSettings,
} from '../../src/local/settings.js';
import { modelsRoot, listInstalledModels, readInstalledModels } from '../../src/local/model-store.js';
import { buildGguf } from '../helpers/gguf-builder.js';

let app: FastifyInstance;

const getSettings = () => app.inject({ method: 'GET', url: '/api/admin/local-models/settings' });
const save = (payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: '/api/admin/local-models/settings', payload });

beforeAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.installStrataForTests();
  // A bare app: the route's own contract is what is under test, not the admin
  // auth preHandler (pinned separately by the server suites).
  app = Fastify();
  registerLocalModelRoutes(app);
  await app.ready();
});

afterAll(async () => {
  const strata = await loadStrataTestBoot();
  strata?.uninstallStrataForTests();
  await app.close();
});

describe('mirror presets', () => {
  test('adds, normalizes and round-trips the operator list', async () => {
    const res = await save({
      hfEndpointPresets: [
        { url: 'https://mirror-a.example/', label: ' A ' },
        { url: ' https://mirror-b.example// ', label: 'B' },
        { url: 'https://mirror-a.example', label: 'dup' },
        { url: '', label: 'empty url is skipped' },
        { url: 'https://cjk.example', label: '一二三四五六七八九十' },
      ],
    });
    expect(res.statusCode).toBe(200);
    const expected = [
      { url: 'https://mirror-a.example', label: 'A' },
      { url: 'https://mirror-b.example', label: 'B' },
      { url: 'https://cjk.example', label: '一二三四五六七八九十' },
    ];
    const body = JSON.parse((await getSettings()).body);
    expect(body.hfEndpointPresets).toEqual(expected);
    // The same list is what the next read of the file gives the picker.
    expect(readLocalModelSettings().hfEndpointPresets).toEqual(expected);
  });

  test('refuses a bad URL, a missing/empty/overlong label and a bare string, leaving the file untouched', async () => {
    const before = readLocalModelSettings().hfEndpointPresets;
    const overlong = `${'x'.repeat(HF_MIRROR_PRESET_LABEL_MAX)}y`;
    for (const payload of [
      { hfEndpointPresets: [{ url: 'ftp://mirror.example', label: 'ftp' }] },
      { hfEndpointPresets: [{ url: 'https://ok.example' }] },
      { hfEndpointPresets: [{ url: 'https://ok.example', label: 42 }] },
      { hfEndpointPresets: [{ url: 'https://ok.example', label: '   ' }] },
      // Counted by code point: eleven CJK characters are eleven characters.
      { hfEndpointPresets: [{ url: 'https://ok.example', label: '一二三四五六七八九十一' }] },
      { hfEndpointPresets: [{ url: 'https://ok.example', label: overlong }] },
      // Bare URL strings are a read-side legacy shape, not a write contract.
      { hfEndpointPresets: ['https://ok.example'] },
      { hfEndpointPresets: 'https://mirror.example' },
    ]) {
      const res = await save(payload);
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).message).toBeTruthy();
    }
    expect(readLocalModelSettings().hfEndpointPresets).toEqual(before);
  });

  test(`refuses more than ${HF_MIRROR_PRESETS_MAX} rows`, async () => {
    const many = Array.from({ length: HF_MIRROR_PRESETS_MAX + 1 }, (_, i) => ({
      url: `https://mirror-${i}.example`,
      label: `m${i}`,
    }));
    const res = await save({ hfEndpointPresets: many });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain(String(HF_MIRROR_PRESETS_MAX));
  });

  test('an empty list clears the field (stored by absence)', async () => {
    const res = await save({ hfEndpointPresets: [] });
    expect(res.statusCode).toBe(200);
    expect(readLocalModelSettings().hfEndpointPresets).toBeUndefined();
    expect(JSON.parse((await getSettings()).body).hfEndpointPresets).toEqual([]);
  });

  test('a preset never changes the effective mirror', async () => {
    await save({ hfEndpoint: 'https://active.example/' });
    await save({ hfEndpointPresets: [{ url: 'https://other.example', label: 'other' }] });
    const body = JSON.parse((await getSettings()).body);
    expect(body.hfEndpoint).toBe('https://active.example');
    expect(body.hfEndpointStored).toBe('https://active.example');
    expect(body.hfEndpointPresets).toEqual([{ url: 'https://other.example', label: 'other' }]);
  });

  test('a hand-edited file is cleaned on read: junk dropped, labels resolved, duplicates collapsed, bound applied', () => {
    fs.writeFileSync(localSettingsFile(), `${JSON.stringify({
      hfEndpointPresets: [
        { url: 'https://dup.example/', label: 'same' },
        { url: 'https://dup.example', label: 'duplicate url' },
        // The interim shape: a bare URL string. Read as a row with the host
        // as its label rather than dropping a mirror the operator saved.
        'https://legacy.example/',
        { url: 'https://nolabel.example', label: '   ' },
        { url: 'https://long.example', label: '一二三四五六七八九十一' },
        'ftp://nope.example',
        'not a url',
        7,
        '',
        ...Array.from({ length: HF_MIRROR_PRESETS_MAX + 4 }, (_, i) => ({ url: `https://m${i}.example`, label: `m${i}` })),
      ],
    })}\n`);

    const stored = readLocalModelSettings().hfEndpointPresets ?? [];
    expect(stored[0]).toEqual({ url: 'https://dup.example', label: 'same' });
    // A host longer than the chip budget keeps its leading label (the part
    // that names the mirror), so the row stays recognisable.
    expect(stored.find((row) => row.url === 'https://legacy.example')).toEqual({
      url: 'https://legacy.example',
      label: 'legacy',
    });
    expect(stored.find((row) => row.url === 'https://nolabel.example')).toEqual({
      url: 'https://nolabel.example',
      label: 'nolabel',
    });
    const clamped = stored.find((row) => row.url === 'https://long.example');
    expect(clamped && [...clamped.label].length).toBe(HF_MIRROR_PRESET_LABEL_MAX);
    expect(stored.some((row) => row.url === 'ftp://nope.example')).toBe(false);
    expect(stored.some((row) => row.url === 'not a url')).toBe(false);
    expect(stored.length).toBeLessThanOrEqual(HF_MIRROR_PRESETS_MAX);
    expect(stored.filter((row) => row.url === 'https://dup.example')).toHaveLength(1);
    // Reading must not rewrite the file: cleanup is a read-side filter, and a
    // future write is what persists the cleaned list.
    expect(JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8')).hfEndpointPresets.length).toBeGreaterThan(HF_MIRROR_PRESETS_MAX);
  });
});

describe('engine console switches', () => {
  test('engines answer enabled by default in console order', async () => {
    const catalog = JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/local-models/engines' })).body);
    // CONSOLE display order: llama.cpp (the default engine) first, then
    // Strata — independent of the registry's ranking. An id the registry
    // does not carry (a default-off niche engine on another branch) simply
    // does not appear.
    expect(catalog.engines.map((e: { id: string }) => e.id)).toEqual(strataPluginAvailable() ? ['llamacpp', 'strata'] : ['llamacpp']);
    const rows = Object.fromEntries(catalog.engines.map((e: { id: string; enabled: boolean }) => [e.id, e.enabled]));
    expect(rows['llamacpp']).toBe(true);
    if (strataPluginAvailable()) expect(rows['strata']).toBe(true);
  });

  test.skipIf(!strataPluginAvailable())('a flip is stored only when it diverges from the default', async () => {
    // strata is default-on: disabling STORES, re-enabling deletes.
    let res = await save({ engines: { strata: { enabled: false } } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8')).engines).toEqual({ strata: { enabled: false } });

    res = await save({ engines: { strata: { enabled: true } } });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8')).engines).toBeUndefined();

    // The catalog reports the flip either way.
    const catalog = JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/local-models/engines' })).body);
    const strata = catalog.engines.find((e: { id: string }) => e.id === 'strata');
    expect(strata.enabled).toBe(true);
  });

  test('an unknown engine and a non-boolean value are refused', async () => {
    let res = await save({ engines: { nope: { enabled: false } } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("unknown engine 'nope'");

    if (!strataPluginAvailable()) return;
    res = await save({ engines: { strata: { enabled: 'off' } } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("engine 'strata' needs an explicit enabled boolean");
  });

  test('a flip does NOT rescan the installed models — the catalog flag is the live half', async () => {
    // A seeded GGUF whose meta was scanned while BOTH engines were enabled.
    // The verdicts were derived under one switch state; a flip leaves the
    // cached row standing on purpose: every enforcement point (launch, install,
    // build, tune) asks `resolveEngineEnabled` itself, and the console pages
    // read the engine catalog's `enabled` flag beside the cached verdicts, so
    // a display-only refresh can never justify a full meta re-derivation.
    const dir = modelsRoot();
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'rescan-probe.gguf');
    fs.writeFileSync(filePath, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'llama.block_count', type: 'uint32', value: 4 },
      { key: 'llama.context_length', type: 'uint32', value: 4096 },
      { key: 'llama.embedding_length', type: 'uint32', value: 512 },
      { key: 'llama.attention.head_count', type: 'uint32', value: 8 },
      { key: 'llama.attention.head_count_kv', type: 'uint32', value: 8 },
    ]));
    const id = 'local-import/rescan-probe.gguf';
    fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify({
      [id]: { id, repo: 'local-import', filename: 'rescan-probe.gguf', filePath, size: fs.statSync(filePath).size, downloadedAt: Date.now() },
    }, null, 2)}\n`);
    const model = () => readInstalledModels()[id];
    // A seeded record carries no meta block: the lazy scan fills it on the
    // first list read, and that is the state a real operator's row is in.
    listInstalledModels();
    expect(model().meta?.engines?.llamacpp?.serves).toBe(true);

    // Disabling llama.cpp answers ok and stores the switch, but the cached
    // verdict is untouched — the PUT is a settings write, not a scan.
    let res = await save({ engines: { llamacpp: { enabled: false } } });
    expect(res.statusCode).toBe(200);
    expect(model().meta?.engines?.llamacpp?.serves).toBe(true);
    const catalog = JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/local-models/engines' })).body);
    expect(catalog.engines.find((e: { id: string }) => e.id === 'llamacpp').enabled).toBe(false);

    // Re-enabling stores the absence row; the verdict was never disturbed.
    res = await save({ engines: { llamacpp: { enabled: true } } });
    expect(res.statusCode).toBe(200);
    expect(model().meta?.engines?.llamacpp?.serves).toBe(true);

    fs.rmSync(filePath, { force: true });
    fs.rmSync(path.join(dir, 'installed.json'), { force: true });
  });

  test('a lazy list re-derives verdicts frozen while the engine was disabled', async () => {
    // The production bug this guards: a verdict scanned while Strata (or any
    // engine) was switch-disabled carries `serves: false` with the disabled
    // reason; a flip never rescans, so the frozen refusal pinned the engine
    // out of the run picker forever — the backend would have served.
    const dir = modelsRoot();
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'frozen-verdict.gguf');
    fs.writeFileSync(filePath, buildGguf([
      { key: 'general.architecture', type: 'string', value: 'llama' },
      { key: 'llama.block_count', type: 'uint32', value: 4 },
      { key: 'llama.context_length', type: 'uint32', value: 4096 },
      { key: 'llama.embedding_length', type: 'uint32', value: 512 },
      { key: 'llama.attention.head_count', type: 'uint32', value: 8 },
      { key: 'llama.attention.head_count_kv', type: 'uint32', value: 8 },
    ]));
    const id = 'local-import/frozen-verdict.gguf';
    // Scan under the disabled state first.
    let res = await save({ engines: { llamacpp: { enabled: false } } });
    expect(res.statusCode).toBe(200);
    fs.writeFileSync(path.join(dir, 'installed.json'), `${JSON.stringify({
      [id]: { id, repo: 'local-import', filename: 'frozen-verdict.gguf', filePath, size: fs.statSync(filePath).size, downloadedAt: Date.now() },
    }, null, 2)}\n`);
    const model = () => readInstalledModels()[id];
    listInstalledModels();
    expect(model().meta?.engines?.llamacpp?.serves).toBe(false);

    // Re-enable WITHOUT any rescan — the exact shape a switch flip leaves.
    res = await save({ engines: { llamacpp: { enabled: true } } });
    expect(res.statusCode).toBe(200);
    expect(model().meta?.engines?.llamacpp?.serves).toBe(false); // still frozen

    // The next lazy list sees the stored refusal disagreeing with the live
    // switch and re-derives: the picker recovers with no explicit rescan.
    listInstalledModels();
    expect(model().meta?.engines?.llamacpp?.serves).toBe(true);
    expect(model().meta?.engines?.llamacpp?.switchRefused).toBeUndefined();

    fs.rmSync(filePath, { force: true });
    fs.rmSync(path.join(dir, 'installed.json'), { force: true });
  });
});

describe('engine preference order', () => {
  const catalogIds = async (): Promise<string[]> => {
    const body = JSON.parse((await app.inject({ method: 'GET', url: '/api/admin/local-models/engines' })).body);
    return body.engines.map((e: { id: string }) => e.id);
  };
  const lead = strataPluginAvailable() ? 'strata' : 'llamacpp';
  const catalogOrder = strataPluginAvailable() ? ['llamacpp', 'strata'] : ['llamacpp'];
  const reversed = strataPluginAvailable() ? ['strata', 'llamacpp'] : ['llamacpp'];

  test.skipIf(!strataPluginAvailable())('a saved order leads the catalog and round-trips through settings', async () => {
    const res = await save({ engineOrder: reversed });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8')).engineOrder).toEqual(reversed);
    expect(await catalogIds()).toEqual(reversed);
    const view = JSON.parse((await getSettings()).body);
    expect(view.engineOrder).toEqual(reversed);
  });

  test.skipIf(!strataPluginAvailable())('a partial list trims, puts the named engines first and keeps the rest in catalog order', async () => {
    const res = await save({ engineOrder: [` ${lead} `] });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8')).engineOrder).toEqual([lead]);
    expect(await catalogIds()).toEqual(strataPluginAvailable() ? ['strata', 'llamacpp'] : ['llamacpp']);
  });

  test('the catalog order (and an empty list) is stored by absence', async () => {
    let res = await save({ engineOrder: catalogOrder });
    expect(res.statusCode).toBe(200);
    expect(fs.readFileSync(localSettingsFile(), 'utf8')).not.toContain('engineOrder');
    expect(await catalogIds()).toEqual(catalogOrder);

    res = await save({ engineOrder: [] });
    expect(res.statusCode).toBe(200);
    expect(fs.readFileSync(localSettingsFile(), 'utf8')).not.toContain('engineOrder');
    expect(JSON.parse((await getSettings()).body).engineOrder).toEqual([]);
  });

  test('unknown ids, a bare string and a non-string entry are refused and write nothing', async () => {
    for (const payload of [
      { engineOrder: ['nope'] },
      { engineOrder: [lead, 7] },
      { engineOrder: lead },
    ]) {
      const res = await save(payload);
      expect(res.statusCode).toBe(400);
    }
    expect(fs.readFileSync(localSettingsFile(), 'utf8')).not.toContain('engineOrder');
  });

  test('a hand-edited file is cleaned on read: junk dropped, duplicates collapsed, unknown ids kept', () => {
    fs.writeFileSync(localSettingsFile(), `${JSON.stringify({
      engineOrder: ['strata', '', 'strata', 7, 'ghost-engine', 'llamacpp'],
    })}\n`);
    // An id whose engine is currently unregistered is KEPT — a package engine
    // must regain its position on reinstall — while the sorter skips it.
    expect(readLocalModelSettings().engineOrder).toEqual(['strata', 'ghost-engine', 'llamacpp']);
  });

  test('an unregistered id in the stored order never hides the real rows', async () => {
    expect(await catalogIds()).toEqual(strataPluginAvailable() ? ['strata', 'llamacpp'] : ['llamacpp']);
  });
});

describe('library sync switches', () => {
  test('a sync with no source enabled is refused before any scan', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/admin/local-models/libraries/sync' });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('no-sources');
  });

  test('stores explicit true rows only; false deletes the row', async () => {
    let res = await save({ librarySync: { lmstudio: true } });
    expect(res.statusCode).toBe(200);
    let stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.librarySync).toEqual({ lmstudio: true });
    let view = JSON.parse((await getSettings()).body);
    expect(view.librarySync).toEqual({ lmstudio: true });

    res = await save({ librarySync: { huggingface: true, ollama: true } });
    expect(res.statusCode).toBe(200);
    stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.librarySync).toEqual({ lmstudio: true, huggingface: true, ollama: true });

    res = await save({ librarySync: { lmstudio: false } });
    expect(res.statusCode).toBe(200);
    stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.librarySync).toEqual({ huggingface: true, ollama: true });

    res = await save({ librarySync: { huggingface: false, ollama: false } });
    expect(res.statusCode).toBe(200);
    stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.librarySync).toBeUndefined();
    view = JSON.parse((await getSettings()).body);
    expect(view.librarySync).toEqual({});
  });

  test('unknown sources (including path) and non-boolean values are refused', async () => {
    let res = await save({ librarySync: { nope: true } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("unknown library 'nope'");

    res = await save({ librarySync: { path: true } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("unknown library 'path'");

    res = await save({ librarySync: { lmstudio: 'on' } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("library 'lmstudio' needs an explicit boolean");
    // Refusals write nothing.
    const stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.librarySync).toBeUndefined();
  });
});

describe('downloadConnections (ADR-0059)', () => {
  test('defaults to 6, stores a valid integer, and stores the default by absence', async () => {
    let view = JSON.parse((await getSettings()).body);
    expect(view.downloadConnections).toBe(6);
    expect(view.downloadConnectionsSource).toBe('default');

    let res = await save({ downloadConnections: 8 });
    expect(res.statusCode).toBe(200);
    let stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.downloadConnections).toBe(8);
    view = JSON.parse((await getSettings()).body);
    expect(view.downloadConnections).toBe(8);
    expect(view.downloadConnectionsSource).toBe('setting');

    res = await save({ downloadConnections: 6 });
    expect(res.statusCode).toBe(200);
    stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.downloadConnections).toBeUndefined();
    view = JSON.parse((await getSettings()).body);
    expect(view.downloadConnections).toBe(6);
    expect(view.downloadConnectionsSource).toBe('default');
  });

  test('refuses non-integers and out-of-range values without touching the file', async () => {
    await save({ downloadConnections: 4 });
    for (const value of [0, 17, 2.5, '4', null]) {
      const res = await save({ downloadConnections: value });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).message).toContain('between 1 and 16');
    }
    const stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.downloadConnections).toBe(4);
  });
});

describe('pipIndex (spawned pip installs)', () => {
  test('round-trips a normalized index URL, clears by absence, and resolves setting → env → default', async () => {
    const savedEnv = process.env.PIP_INDEX_URL;
    try {
      let res = await save({ pipIndex: ' https://mirror.example/simple/// ' });
      expect(res.statusCode).toBe(200);
      let stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
      expect(stored.pipIndex).toBe('https://mirror.example/simple');
      let view = JSON.parse((await getSettings()).body);
      expect(view.pipIndex).toBe('https://mirror.example/simple');
      expect(view.pipIndexStored).toBe('https://mirror.example/simple');
      expect(view.pipIndexSource).toBe('setting');

      res = await save({ pipIndex: '' });
      expect(res.statusCode).toBe(200);
      stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
      expect(stored.pipIndex).toBeUndefined();
      delete process.env.PIP_INDEX_URL;
      view = JSON.parse((await getSettings()).body);
      expect(view.pipIndex).toBe('https://pypi.org/simple');
      expect(view.pipIndexStored).toBe('');
      expect(view.pipIndexSource).toBe('default');

      process.env.PIP_INDEX_URL = 'https://env.example/simple/';
      view = JSON.parse((await getSettings()).body);
      expect(view.pipIndex).toBe('https://env.example/simple');
      expect(view.pipIndexSource).toBe('env');
    } finally {
      if (savedEnv === undefined) delete process.env.PIP_INDEX_URL;
      else process.env.PIP_INDEX_URL = savedEnv;
    }
  });

  test('refuses a non-http(s) URL without touching the stored value', async () => {
    await save({ pipIndex: 'https://keep.example/simple' });
    for (const value of ['ftp://bad.example/simple', 'not a url']) {
      const res = await save({ pipIndex: value });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).message).toContain('http:// or https://');
    }
    const stored = JSON.parse(fs.readFileSync(localSettingsFile(), 'utf8'));
    expect(stored.pipIndex).toBe('https://keep.example/simple');
    await save({ pipIndex: '' });
  });
});
