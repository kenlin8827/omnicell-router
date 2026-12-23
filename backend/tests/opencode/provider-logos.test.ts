import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetCredentialStoreForTests } from '../../src/opencode/credentials/factory.js';
import { setProviderTakedownStoreForTests } from '../../src/providers/provider-takedown.js';
import { loadConfig, saveConfig } from '../../src/config/index.js';
import { createServer } from '../../src/server.js';

/**
 * Operator-uploaded provider logos (backend/src/opencode/provider-logos.ts).
 * Hermetic: per-test XDG / OCR_HOME sandbox — the logo directory, the
 * defs file and every lookup resolve under the same root the routes
 * use. The upload/serving/roster plumbing runs through the full
 * console app (the credentials-console-routes harness pattern); the
 * rest pins the state layer the routes and views share.
 */

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000148afa4710000000049454e44ae426082',
  'hex'
);

const {
  saveProviderLogo,
  deleteProviderLogo,
  providerLogoFile,
  providerLogoApiPath,
  providerLogosSignature,
  sniffImageMime,
} = await import('../../src/opencode/provider-logos.js');
const { upsertProviderDef, deleteProviderDef, listConfigProviders } = await import(
  '../../src/opencode/user-config.js'
);

// The full console app for the route plumbing — one instance per
// process (the isolated test runner sandboxes the environment), with
// webAuth disabled exactly like the credentials-console-routes harness.
const baseConfig = loadConfig();
baseConfig.host = '127.0.0.1';
baseConfig.webAuth = { enabled: false };
const { app } = createServer(baseConfig, true);

let tmpDir: string;
let oldOcrHome: string | undefined;
let oldCfg: string | undefined;
let oldData: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-provider-logos-'));
  oldOcrHome = process.env.OCR_HOME;
  oldCfg = process.env.XDG_CONFIG_HOME;
  oldData = process.env.XDG_DATA_HOME;
  process.env.OCR_HOME = path.join(tmpDir, 'home');
  process.env.XDG_CONFIG_HOME = path.join(tmpDir, 'config');
  process.env.XDG_DATA_HOME = path.join(tmpDir, 'data');
  // The takedown ledger resolves its path lazily — drop the singleton
  // so every test binds its own sandbox. The credential store binds to
  // the OCR file with an inert sync-client fetch seam (no key is ever
  // pushed by these tests).
  setProviderTakedownStoreForTests(undefined);
  resetCredentialStoreForTests(
    {
      configDir: path.join(tmpDir, 'config', 'opencode'),
      dataDir: path.join(tmpDir, 'data', 'opencode'),
      authJsonPath: path.join(tmpDir, 'data', 'opencode', 'auth.json'),
      opencodeDbPath: path.join(tmpDir, 'data', 'opencode', 'opencode.db'),
      installedVersionPath: path.join(tmpDir, 'config', 'opencode', 'installed.version'),
      ocrHome: path.join(tmpDir, 'home'),
      serviceJsonCandidates: [path.join(tmpDir, 'config', 'opencode', 'service.json')],
    },
    undefined,
    async () => new Response('{}', { status: 200 }),
    { env: {}, now: () => 1 }
  );
});

afterEach(() => {
  if (oldOcrHome === undefined) delete process.env.OCR_HOME;
  else process.env.OCR_HOME = oldOcrHome;
  if (oldCfg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = oldCfg;
  if (oldData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = oldData;
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

describe('sniffImageMime', () => {
  it('reads the raster magics and the svg root element', () => {
    expect(sniffImageMime(PNG_BYTES)).toBe('image/png');
    expect(sniffImageMime(Buffer.from('ffd8ffe000104a46494600', 'hex'))).toBe('image/jpeg');
    expect(sniffImageMime(Buffer.from('000001000100101010', 'hex'))).toBe('image/x-icon');
    expect(sniffImageMime(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))).toBe('image/webp');
    expect(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml');
    expect(sniffImageMime(Buffer.from('<?xml version="1.0"?><svg xmlns="x"/>'))).toBe('image/svg+xml');
    expect(sniffImageMime(Buffer.from('not an image'))).toBeUndefined();
  });
});

describe('saveProviderLogo', () => {
  it('stores the sniffed format and replaces the previous variant', () => {
    const first = saveProviderLogo('my-relay', PNG_BYTES);
    expect(first).toEqual({ ok: true, mime: 'image/png' });
    expect(providerLogoFile('my-relay')).toBe(path.join(path.join(process.env.OCR_HOME!, 'provider-logos'), 'my-relay.png'));

    // A different format sweeps the old spelling — one file per id.
    const second = saveProviderLogo('my-relay', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    expect(second).toEqual({ ok: true, mime: 'image/svg+xml' });
    const dir = path.join(process.env.OCR_HOME!, 'provider-logos');
    expect(fs.readdirSync(dir)).toEqual(['my-relay.svg']);
  });

  it('stores ico as its own variant (swept by a later format)', () => {
    const ico = saveProviderLogo('my-relay', Buffer.from('000001000100101010', 'hex'));
    expect(ico).toEqual({ ok: true, mime: 'image/x-icon' });
    const dir = path.join(process.env.OCR_HOME!, 'provider-logos');
    expect(fs.readdirSync(dir)).toEqual(['my-relay.ico']);
    saveProviderLogo('my-relay', PNG_BYTES);
    expect(fs.readdirSync(dir)).toEqual(['my-relay.png']);
  });

  it('refuses an unknown payload (415), an oversized one (413) and a bad id', () => {
    const refused = saveProviderLogo('my-relay', Buffer.from('not an image'));
    expect(refused).toMatchObject({ ok: false, statusCode: 415 });
    const oversized = saveProviderLogo('my-relay', Buffer.alloc(2 * 1024 * 1024, 1));
    expect(oversized).toMatchObject({ ok: false, statusCode: 413 });
    const badId = saveProviderLogo('../escape', PNG_BYTES);
    expect(badId).toMatchObject({ ok: false, statusCode: 400 });
    expect(fs.existsSync(path.join(process.env.OCR_HOME!, 'provider-logos'))).toBe(false);
  });

  it('refuses Windows-reserved device names and trailing-dot stems with 400', () => {
    for (const id of ['con', 'prn', 'aux', 'nul', 'com1', 'lpt9', 'con.foo', 'aux.']) {
      const res = saveProviderLogo(id, PNG_BYTES);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.statusCode).toBe(400);
    }
  });
});

describe('deleteProviderLogo', () => {
  it('removes every variant of the id', () => {
    saveProviderLogo('my-relay', PNG_BYTES);
    expect(providerLogoFile('my-relay')).toBeDefined();
    deleteProviderLogo('my-relay');
    expect(providerLogoFile('my-relay')).toBeUndefined();
    // An id that never stored anything is a no-op (and a path-safety no-op).
    expect(() => deleteProviderLogo('../escape')).not.toThrow();
    expect(providerLogoFile('../escape')).toBeUndefined();
  });
});

describe('view plumbing', () => {
  it('exposes the upload through the defs view and drops it with the def', () => {
    const created = upsertProviderDef({ id: 'my-relay', baseURL: 'https://relay.example.com/v1' });
    expect(created).toEqual({ success: true });
    // No upload yet — no logo path.
    expect(listConfigProviders().find((p: { id: string }) => p.id === 'my-relay')?.logo).toBeUndefined();

    saveProviderLogo('my-relay', PNG_BYTES);
    const withLogo = listConfigProviders().find((p: { id: string }) => p.id === 'my-relay');
    // The serving path carries a version bust: a replace stores
    // different bytes under the same path, and an unchanged img
    // src is never re-fetched.
    expect(withLogo?.logo).toMatch(/^\/api\/admin\/opencode\/providers\/my-relay\/logo\?v=[\d.]+-\d+$/);

    expect(deleteProviderDef('my-relay')).toEqual({ success: true });
    expect(listConfigProviders().find((p: { id: string }) => p.id === 'my-relay')).toBeUndefined();
  });

  it('moves the version bust on replace', () => {
    saveProviderLogo('my-relay', PNG_BYTES);
    const v1 = providerLogoApiPath('my-relay')!;
    saveProviderLogo('my-relay', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    const v2 = providerLogoApiPath('my-relay')!;
    expect(v1).not.toBe(v2);
    expect(v1.startsWith('/api/admin/opencode/providers/my-relay/logo')).toBe(true);
  });

  it('drifts the ocr-store signature on upload, replace and delete', () => {
    expect(providerLogosSignature()).toBe('');
    saveProviderLogo('my-relay', PNG_BYTES);
    const after = providerLogosSignature();
    expect(after).not.toBe('');
    // A replacement moves the signature even when the spelling
    // (and the file count) stays the same.
    saveProviderLogo('my-relay', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    expect(providerLogosSignature()).not.toBe(after);
    deleteProviderLogo('my-relay');
    expect(providerLogosSignature()).toBe('');
  });

  it('maps the serving path only while a file is present', () => {
    expect(providerLogoApiPath('my-relay')).toBeUndefined();
    saveProviderLogo('my-relay', PNG_BYTES);
    expect(providerLogoApiPath('my-relay')).toMatch(/^\/api\/admin\/opencode\/providers\/my-relay\/logo\?v=[\d.]+-\d+$/);
    deleteProviderLogo('my-relay');
    expect(providerLogoApiPath('my-relay')).toBeUndefined();
  });
});

describe('provider logo routes', () => {
  const upload = (id: string, body: Buffer) =>
    app.inject({
      method: 'POST',
      url: `/api/admin/opencode/providers/${id}/logo`,
      payload: body,
      headers: { 'content-type': 'application/octet-stream' },
    });

  it('upload → serve → roster view → clear → def delete sweeps the file', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/opencode/providers',
      // A credential is part of a routable create (the route refuses a keyless
      // def — boot would exclude it as no_credential), so the fixture brings one.
      payload: { id: 'my-relay', baseURL: 'https://relay.example.com/v1', apiKey: 'sk-logo-relay' },
    });
    expect(created.statusCode).toBe(200);

    // A logo decorates a DEFINED provider — a typo'd id has no node.
    const typo = await upload('nope-nope', PNG_BYTES);
    expect(typo.statusCode).toBe(404);

    const up = await upload('my-relay', PNG_BYTES);
    expect(up.statusCode).toBe(200);
    expect(up.json().success).toBe(true);
    expect(String(up.json().logo)).toMatch(/^\/api\/admin\/opencode\/providers\/my-relay\/logo\?v=[\d.]+-\d+$/);

    // A JSON body is not an image upload: refuse it as a media-type mismatch
    // instead of letting it crash the byte sniffer.
    const jsonBody = await app.inject({
      method: 'POST',
      url: '/api/admin/opencode/providers/my-relay/logo',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ not: 'bytes' }),
    });
    expect(jsonBody.statusCode).toBe(415);
    expect(String(jsonBody.headers.accept)).toContain('image/png');

    // The route declares the logo cap itself, so the framework refuses an
    // oversized upload through the admin envelope before the handler runs.
    const oversized = await upload('my-relay', Buffer.concat([PNG_BYTES, Buffer.alloc(1024 * 1024)]));
    expect(oversized.statusCode).toBe(413);
    expect(typeof oversized.json().message).toBe('string');
    expect(oversized.json().error).toBeUndefined();

    // Serve: bytes + lockdown headers (SVG can carry scripts) + ETag 304.
    const served = await app.inject({ method: 'GET', url: '/api/admin/opencode/providers/my-relay/logo' });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toContain('image/png');
    expect(served.headers['x-content-type-options']).toBe('nosniff');
    expect(served.headers['content-security-policy']).toContain("default-src 'none'");
    expect(served.headers['cache-control']).toBe('no-cache');
    const notModified = await app.inject({
      method: 'GET',
      url: '/api/admin/opencode/providers/my-relay/logo',
      headers: { 'if-none-match': String(served.headers.etag) },
    });
    expect(notModified.statusCode).toBe(304);

    // A payload that is none of the supported formats is refused with the
    // negotiation field its cause owns (§15.5.16).
    const bad = await upload('my-relay', Buffer.from('not an image'));
    expect(bad.statusCode).toBe(415);
    expect(String(bad.headers.accept)).toContain('image/png');

    // The roster row carries the serving path through the aggregate.
    const roster = await app.inject({ method: 'GET', url: '/api/admin/opencode/providers' });
    const row = roster.json().providers?.find((p: { id: string }) => p.id === 'my-relay');
    expect(String(row?.logo)).toMatch(/^\/api\/admin\/opencode\/providers\/my-relay\/logo\?v=[\d.]+-\d+$/);

    // Clear, then a re-upload followed by the provider delete: the
    // logo file is swept with the def it decorated.
    const clear = await app.inject({ method: 'DELETE', url: '/api/admin/opencode/providers/my-relay/logo' });
    expect(clear.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/admin/opencode/providers/my-relay/logo' })).statusCode).toBe(404);

    // ICO round-trip: the sniffed format decides the served MIME.
    await upload('my-relay', Buffer.from('000001000100101010', 'hex'));
    const icoServed = await app.inject({ method: 'GET', url: '/api/admin/opencode/providers/my-relay/logo' });
    expect(icoServed.statusCode).toBe(200);
    expect(icoServed.headers['content-type']).toContain('image/x-icon');
    // The 415 Accept field names the module's full set.
    const badAfter = await upload('my-relay', Buffer.from('junk'));
    expect(String(badAfter.headers.accept)).toContain('image/x-icon');

    await upload('my-relay', PNG_BYTES);
    const del = await app.inject({ method: 'DELETE', url: '/api/admin/opencode/providers/my-relay' });
    expect(del.statusCode).toBe(200);
    const logosDir = path.join(process.env.OCR_HOME!, 'provider-logos');
    expect(fs.existsSync(logosDir) ? fs.readdirSync(logosDir) : []).toEqual([]);
  });

  it('decodes a text/plain SVG as UTF-8 so non-ASCII glyphs survive', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/opencode/providers',
      payload: { id: 'text-logo', baseURL: 'https://relay.example.com/v1', apiKey: 'sk-text-logo' },
    });
    expect(created.statusCode).toBe(200);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>品牌</text></svg>';
    const up = await app.inject({
      method: 'POST',
      url: '/api/admin/opencode/providers/text-logo/logo',
      payload: svg,
      headers: { 'content-type': 'text/plain' },
    });
    expect(up.statusCode).toBe(200);
    const served = await app.inject({ method: 'GET', url: '/api/admin/opencode/providers/text-logo/logo' });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toContain('image/svg+xml');
    expect(Buffer.from(served.rawPayload).toString('utf8')).toBe(svg);
  });

  it('keeps the previous logo when a replacement cannot be written', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/opencode/providers',
      payload: { id: 'keep-logo', baseURL: 'https://relay.example.com/v1', apiKey: 'sk-keep-logo' },
    });
    expect(created.statusCode).toBe(200);
    saveProviderLogo('keep-logo', PNG_BYTES);
    // A directory where the target SVG file must go makes the atomic write fail.
    const dir = path.join(process.env.OCR_HOME!, 'provider-logos');
    fs.mkdirSync(path.join(dir, 'keep-logo.svg'), { recursive: true });
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    // saveProviderLogo returns a 500 result on the failed write; the PNG must survive.
    const result = saveProviderLogo('keep-logo', svg);
    expect(result.ok).toBe(false);
    // Drop the injected blocker so the lookup sees exactly what the failed
    // write left behind: the previous PNG, untouched.
    fs.rmSync(path.join(dir, 'keep-logo.svg'), { recursive: true, force: true });
    const served = await app.inject({ method: 'GET', url: '/api/admin/opencode/providers/keep-logo/logo' });
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toContain('image/png');
    expect(Buffer.from(served.rawPayload).equals(PNG_BYTES)).toBe(true);
  });

  it('sweeps the stored file and never leaves two format spellings behind', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/admin/opencode/providers',
      payload: { id: 'one-logo', baseURL: 'https://relay.example.com/v1', apiKey: 'sk-one-logo' },
    });
    expect(created.statusCode).toBe(200);
    saveProviderLogo('one-logo', PNG_BYTES);
    saveProviderLogo('one-logo', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
    const dir = path.join(process.env.OCR_HOME!, 'provider-logos');
    expect(fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith('one-logo.')) : []).toEqual(['one-logo.svg']);
  });

  // LAST — it points the catalog at a local mock source, and the
  // singleton keeps that source for the rest of the process.
  it('decorates a CATALOG-covered provider (no def node)', async () => {
    // A local BASELINE provider-catalog source covering `abliteration` — the
    // models.dev shape, no def node anywhere. The id must be the baseline id:
    // only it seeds model entries, and a list without it gets the real
    // models.dev row re-injected (this test stays off the network).
    const catalogBody = JSON.stringify({ abliteration: { name: 'Abliteration', models: {} } });
    const mock = Bun.serve({
      port: 0,
      fetch: () => new Response(catalogBody, { headers: { 'content-type': 'application/json' } }),
    });
    const { catalogRepository } = await import('../../src/opencode/catalog/repository.js');
    try {
      saveConfig({
        catalog: {
          sources: [{ id: 'models-dev', type: 'provider-catalog', url: `http://127.0.0.1:${mock.port}/api.json`, enabled: true, priority: 10 }],
        },
      });
      catalogRepository.resetForTests();
      await catalogRepository.applyConfig(loadConfig().catalog).start();
      // The mock shares the baseline id (only it seeds model entries), so it also
      // shares that id's disk cache — and app boot in this process already
      // refreshed it from the real origin. Force one sync so the loopback payload
      // is the one under test instead of a fresh 24 h cache.
      await catalogRepository.refreshSource('models-dev');

      // Not defined, not connected — but catalog-covered: the
      // connect tab renders the row, so the upload decorates it.
      const up = await upload('abliteration', PNG_BYTES);
      expect(up.statusCode).toBe(200);
      expect(String(up.json().logo)).toMatch(/^\/api\/admin\/opencode\/providers\/abliteration\/logo\?v=[\d.]+-\d+$/);

      // The connect catalog row carries the upload, outranking the
      // sourced mark (models.dev logo URL).
      const cat = await app.inject({ method: 'GET', url: '/api/admin/opencode/catalog' });
      const row = cat.json().providers?.find((p: { id: string }) => p.id === 'abliteration');
      expect(String(row?.logo)).toMatch(/^\/api\/admin\/opencode\/providers\/abliteration\/logo\?v=/);

      // A typo'd id is covered by neither — still refused.
      const typo = await upload('nope-nope', PNG_BYTES);
      expect(typo.statusCode).toBe(404);

      // Redefining a catalog id as custom stays forbidden (shadow
      // guard) — the logo hangs on the catalog row instead.
      const create = await app.inject({
        method: 'POST',
        url: '/api/admin/opencode/providers',
        payload: { id: 'abliteration', baseURL: 'https://relay.example.com/v1' },
      });
      expect(create.statusCode).toBe(409);
    } finally {
      mock.stop(true);
      catalogRepository.resetForTests();
    }
  });
});
