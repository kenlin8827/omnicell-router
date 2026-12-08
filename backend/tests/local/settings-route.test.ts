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
import fs from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerLocalModelRoutes } from '../../src/routes/local-models.js';
import {
  HF_MIRROR_PRESETS_MAX,
  HF_MIRROR_PRESET_LABEL_MAX,
  localSettingsFile,
  readLocalModelSettings,
} from '../../src/local/settings.js';

let app: FastifyInstance;

const getSettings = () => app.inject({ method: 'GET', url: '/api/admin/local-models/settings' });
const save = (payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: '/api/admin/local-models/settings', payload });

beforeAll(async () => {
  // A bare app: the route's own contract is what is under test, not the admin
  // auth preHandler (pinned separately by the server suites).
  app = Fastify();
  registerLocalModelRoutes(app);
  await app.ready();
});

afterAll(async () => {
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
    expect(catalog.engines.map((e: { id: string }) => e.id)).toEqual(['llamacpp', 'strata']);
    const rows = Object.fromEntries(catalog.engines.map((e: { id: string; enabled: boolean }) => [e.id, e.enabled]));
    expect(rows['llamacpp']).toBe(true);
    expect(rows['strata']).toBe(true);
  });

  test('a flip is stored only when it diverges from the default', async () => {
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

    res = await save({ engines: { strata: { enabled: 'off' } } });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).message).toContain("engine 'strata' needs an explicit enabled boolean");
  });
});
